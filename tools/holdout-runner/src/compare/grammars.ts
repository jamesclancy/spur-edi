// The grammars an `expect.outbound` entry's `grammar` names (CR-037 section 14): a tenant grammar
// of the scenario's bundle, keyed `<editype>/<messageType>/<version>` as WP-522 keys them, or a
// shared pack of @spur/grammar-packs. Overlays resolve against the bundle first, then the packs.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Editype, readBundleArchive } from '@spur/domain';
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  type GrammarFormat,
  type GrammarSource,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';
import { z } from 'zod';

export type GrammarLookup =
  { found: true; grammar: EffectiveGrammar } | { found: false; reason: 'missing' | 'invalid' };

/** Looks a grammar up by its bundle key. */
export type GrammarBook = (key: string) => GrammarLookup;

const KEY = /^([a-z0-9]+)\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([1-9]\d*)$/;

/** The grammar body of a bundle entry: a grammar document (WP-522 exports the row's body). */
const bundleGrammar = z.looseObject({
  body: z.looseObject({
    grammar: z.literal(1),
    editype: z.string().min(1),
    messageType: z.string().min(1),
    version: z.number().int().positive(),
  }),
});

/** The tenant grammars of a bundle archive; none when it cannot be read. */
export function bundleGrammars(bundle: Uint8Array): GrammarDocument[] {
  const read = readBundleArchive(bundle);
  if (!read.ok) return [];
  return read.content.grammars.flatMap((entry) => {
    const parsed = bundleGrammar.safeParse(entry);
    // The document is checked in full when it resolves (validateGrammar).
    return parsed.success ? [parsed.data.body as unknown as GrammarDocument] : [];
  });
}

const packDir = (path: string): string =>
  dirname(fileURLToPath(import.meta.resolve(`@spur/grammar-packs/${path}`)));

interface SampleEntry {
  path: string;
  editype: string;
  messageType: string;
  format: GrammarFormat;
}

/** The variable naming a folder of generated directory packs, one subfolder per release. */
export const EDIFACT_PACKS_ENV = 'SPUR_EDIFACT_PACKS';

/** A message type of a UN/EDIFACT directory release, such as `ORDERS_D96A`; group 1 the release. */
const DIRECTORY_TYPE = /^[A-Z0-9]{6}_(D\d{2}[A-Z])$/;

/**
 * Folders that may hold generated directory packs, in lookup order (as apps/cli): the importer's
 * default output in @spur/grammar-packs (git-ignored), then the folder SPUR_EDIFACT_PACKS names.
 * Q-1095: directory packs are not shipped; users generate them with tools/edifact-importer.
 */
export function generatedPackRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [join(packDir('samples/manifest.json'), '..', 'edifact')];
  const configured = env[EDIFACT_PACKS_ENV];
  if (configured !== undefined && configured !== '') roots.push(configured);
  return roots;
}

// SPEC-Q-415 point 5: the shared packs are the @spur/grammar-packs files.
/**
 * The shared packs as a grammar source, read on first lookup of a message type: a generated
 * UN/EDIFACT directory pack (found in `roots`, Q-1095) and the invented CONTRL test grammar, then
 * the sample grammars (the order apps/cli uses, SPEC-Q-242). A directory message type with no
 * generated pack is missing.
 */
export function packSource(roots: readonly string[] = generatedPackRoots()): GrammarSource {
  const contrl = packDir('test-grammars/edifact/CONTRL_22.yaml');
  const cache = new Map<string, GrammarDocument[]>();
  let samples: { dir: string; list: SampleEntry[] } | undefined;
  const load = (editype: Editype, messageType: string): GrammarDocument[] => {
    const key = `${editype}/${messageType}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const docs: GrammarDocument[] = [];
    if (editype === 'edifact' && /^[A-Za-z0-9_]+$/.test(messageType)) {
      const release = DIRECTORY_TYPE.exec(messageType)?.[1];
      const generated =
        release === undefined
          ? undefined
          : roots.map((r) => join(r, release)).find((d) => existsSync(join(d, 'manifest.json')));
      if (generated !== undefined) {
        const file = join(generated, `${messageType}.json`);
        if (existsSync(file)) docs.push(parseGrammar(readFileSync(file, 'utf8'), 'json'));
      }
      // Q-1095: CONTRL is the invented test grammar, the same structure in Spur's own wording.
      const invented = join(contrl, `${messageType}.yaml`);
      if (existsSync(invented)) docs.push(parseGrammar(readFileSync(invented, 'utf8'), 'yaml'));
    }
    if (docs.length === 0) {
      if (samples === undefined) {
        const dir = packDir('samples/manifest.json');
        const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
          samples: SampleEntry[];
        };
        samples = { dir, list: manifest.samples };
      }
      for (const s of samples.list) {
        if (s.editype === editype && s.messageType === messageType) {
          docs.push(parseGrammar(readFileSync(join(samples.dir, s.path), 'utf8'), s.format));
        }
      }
    }
    cache.set(key, docs);
    return docs;
  };
  return (editype, messageType, version) =>
    grammarSource(load(editype, messageType))(editype, messageType, version);
}

/**
 * A grammar book over the bundle's grammars and the packs. A message type the bundle defines is
 * never looked up in the packs. Lookups are cached; nothing is read until the first one.
 */
export function grammarBook(
  bundle: () => Uint8Array | undefined,
  packs: GrammarSource = packSource(),
): GrammarBook {
  let own: GrammarDocument[] | undefined;
  const cache = new GrammarCache();
  const results = new Map<string, GrammarLookup>();
  return (key) => {
    const known = results.get(key);
    if (known !== undefined) return known;
    let result: GrammarLookup;
    const match = KEY.exec(key);
    if (match === null) {
      result = { found: false, reason: 'missing' };
    } else {
      const bytes = bundle();
      own ??= bytes === undefined ? [] : bundleGrammars(bytes);
      const docs = own;
      const local = grammarSource(docs);
      const source: GrammarSource = (editype, messageType, version) =>
        docs.some((d) => d.editype === editype && d.messageType === messageType)
          ? local(editype, messageType, version)
          : packs(editype, messageType, version);
      const [, editype = '', messageType = '', version = ''] = match;
      if (source(editype as Editype, messageType, Number(version)) === undefined) {
        result = { found: false, reason: 'missing' };
      } else {
        try {
          const ref = { editype: editype as Editype, messageType, version: Number(version) };
          result = { found: true, grammar: loadGrammar(ref, source, cache).compiled };
        } catch {
          result = { found: false, reason: 'invalid' };
        }
      }
    }
    results.set(key, result);
    return result;
  };
}
