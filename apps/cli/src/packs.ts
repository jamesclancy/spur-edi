import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Editype, SpurError } from '@spur/domain';
import {
  type GrammarDocument,
  type GrammarFormat,
  type GrammarSource,
  grammarSource,
  parseGrammar,
} from '@spur/grammar';

// The grammars `spur mapping test` resolves against: the folder's own `grammars/`, then the shared
// packs of @spur/grammar-packs (WP-205). SPEC-Q-242: a generated UN/EDIFACT directory pack comes
// before the sample grammars, so a message type both hold resolves to the full directory.
// Q-1095: directory packs are not shipped. Users generate them with tools/edifact-importer from
// their own UNECE download, into the git-ignored packages/grammar-packs/edifact/<release>, or into
// any folder named by SPUR_EDIFACT_PACKS (one subfolder per release). Nothing is fetched.

/** The grammar format of a file name, or null for a file that is not a grammar. */
export function grammarFormat(file: string): GrammarFormat | null {
  if (/\.ya?ml$/i.test(file)) return 'yaml';
  if (/\.json$/i.test(file)) return 'json';
  return null;
}

const packDir = (path: string): string =>
  dirname(fileURLToPath(import.meta.resolve(`@spur/grammar-packs/${path}`)));

/** The variable naming a folder of generated directory packs, one subfolder per release. */
export const EDIFACT_PACKS_ENV = 'SPUR_EDIFACT_PACKS';

/** A message type of a UN/EDIFACT directory release, such as `ORDERS_D96A`; group 1 the release. */
const DIRECTORY_TYPE = /^[A-Z0-9]{6}_(D\d{2}[A-Z])$/;

/**
 * Folders that may hold generated directory packs, in lookup order: the importer's default
 * output in @spur/grammar-packs (git-ignored), then the folder SPUR_EDIFACT_PACKS names.
 */
export function generatedPackRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [join(packDir('samples/manifest.json'), '..', 'edifact')];
  const configured = env[EDIFACT_PACKS_ENV];
  if (configured !== undefined && configured !== '') roots.push(configured);
  return roots;
}

/** The error for a directory message type with no generated pack: how to generate one. */
function noPack(messageType: string, release: string, roots: readonly string[]): SpurError {
  const looked = roots.map((r) => join(r, release)).join(', ');
  return new SpurError(
    'GRAMMAR_INVALID',
    `Grammar edifact/${messageType} needs the UN/EDIFACT ${release} pack, which Spur does not ` +
      `ship (Q-1095), and none was found in ${looked}. Download the ${release} directory from ` +
      `UNECE and generate the pack: pnpm --filter @spur/edifact-importer run import -- ` +
      `--release ${release} --source <download folder>; or set ${EDIFACT_PACKS_ENV} to a ` +
      `folder that holds ${release}/manifest.json.`,
    { details: { messageType, release, looked: roots.map((r) => join(r, release)) } },
  );
}

interface SampleEntry {
  path: string;
  editype: string;
  messageType: string;
  format: GrammarFormat;
}

export interface PackSourceOptions {
  /** Folders that may hold generated directory packs; default generatedPackRoots(). */
  roots?: readonly string[];
}

/**
 * The shared packs as a grammar source. Files are read on first lookup of their message type, so
 * a run reads only the grammars its mapping uses. A directory message type (`ORDERS_D96A`) that
 * neither a generated pack nor the samples hold fails with how to generate the pack, when no
 * pack for its release was found; with a pack present it is simply not found.
 */
export function packSource(options: PackSourceOptions = {}): GrammarSource {
  const roots = options.roots ?? generatedPackRoots();
  const releaseDir = (release: string): string | undefined =>
    roots.map((r) => join(r, release)).find((d) => existsSync(join(d, 'manifest.json')));
  const samples = packDir('samples/manifest.json');
  const manifest = JSON.parse(readFileSync(join(samples, 'manifest.json'), 'utf8')) as {
    samples: SampleEntry[];
  };
  const cache = new Map<string, GrammarDocument[]>();
  const load = (editype: Editype, messageType: string): GrammarDocument[] => {
    const key = `${editype}/${messageType}`;
    let docs = cache.get(key);
    if (docs !== undefined) return docs;
    docs = [];
    const release = editype === 'edifact' ? DIRECTORY_TYPE.exec(messageType)?.[1] : undefined;
    const dir = release === undefined ? undefined : releaseDir(release);
    const file = dir === undefined ? undefined : join(dir, `${messageType}.json`);
    if (file !== undefined && existsSync(file)) {
      docs.push(parseGrammar(readFileSync(file, 'utf8'), 'json'));
    } else {
      for (const s of manifest.samples) {
        if (s.editype === editype && s.messageType === messageType) {
          docs.push(parseGrammar(readFileSync(join(samples, s.path), 'utf8'), s.format));
        }
      }
    }
    if (docs.length === 0 && release !== undefined && dir === undefined) {
      throw noPack(messageType, release, roots);
    }
    cache.set(key, docs);
    return docs;
  };
  return (editype, messageType, version) =>
    grammarSource(load(editype, messageType))(editype, messageType, version);
}

/** Local grammars first: a message type the folder defines is never looked up in the packs. */
export function layeredSource(
  local: readonly GrammarDocument[],
  packs: GrammarSource,
): GrammarSource {
  const own = grammarSource(local);
  return (editype, messageType, version) => {
    const mine = local.some((d) => d.editype === editype && d.messageType === messageType);
    return mine ? own(editype, messageType, version) : packs(editype, messageType, version);
  };
}
