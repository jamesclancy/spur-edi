// Generated UN/EDIFACT directory packs (REQ-GRM-021, Q-969, Q-1095). Spur ships none: an operator
// generates them with tools/edifact-importer from their own UNECE download, into the git-ignored
// edifact/<release>/ of this package or into $SPUR_EDIFACT_PACKS/<release>/. The source below
// reads one grammar file when its message type is first looked up, and only from that message's
// release folder, so creating it reads nothing and adding a directory adds nothing to cold start.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type GrammarDocument, type GrammarSource, parseGrammar } from '@spur/grammar';

/** The variable naming a folder of generated packs, one subfolder per release. */
export const EDIFACT_PACKS_ENV = 'SPUR_EDIFACT_PACKS';

/** The importer's default output folder (git-ignored), the same from src/ and dist/. */
export const OWN_PACKS_ROOT = fileURLToPath(new URL('../edifact/', import.meta.url));

/** The file of a generated pack that marks a release folder as a pack. */
export const PACK_MANIFEST = 'manifest.json';

/**
 * A message type of a directory release, such as `ORDERS_D01B`; group 1 is the release. Both
 * patterns are also the path guard: only six capitals or digits and a release id can reach a
 * file name, so `../`, `/`, NUL or a newline never touch the filesystem.
 */
const DIRECTORY_TYPE = /^[A-Z0-9]{6}_(D\d{2}[A-Z])$/;
const RELEASE = /^D\d{2}[A-Z]$/;

/** The release of a directory message type (`ORDERS_D01B` gives `D01B`), else undefined. */
export function directoryRelease(messageType: string): string | undefined {
  return DIRECTORY_TYPE.exec(messageType)?.[1];
}

/** Folders that may hold generated packs, in lookup order: this package's, then the variable's. */
export function directoryPackRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env[EDIFACT_PACKS_ENV];
  return configured === undefined || configured === ''
    ? [OWN_PACKS_ROOT]
    : [OWN_PACKS_ROOT, configured];
}

/** The file access the source uses; tests pass a recording one. */
export interface PackFiles {
  exists(path: string): boolean;
  read(path: string): string;
}

export const nodePackFiles: PackFiles = {
  exists: (path) => existsSync(path),
  read: (path) => readFileSync(path, 'utf8'),
};

/** The first `<root>/<release>` folder holding a pack manifest, else undefined. */
export function findDirectoryPack(
  release: string,
  roots: readonly string[] = directoryPackRoots(),
  files: PackFiles = nodePackFiles,
): string | undefined {
  if (!RELEASE.test(release)) return undefined;
  return roots.map((r) => join(r, release)).find((d) => files.exists(join(d, PACK_MANIFEST)));
}

export interface DirectoryPackSourceOptions {
  /** Folders that may hold generated packs; default directoryPackRoots(). */
  roots?: readonly string[];
  files?: PackFiles;
}

/**
 * The generated directory packs as a grammar source. Nothing is read until a lookup; a lookup
 * reads that release's folder only, once per message type. A type that is not a directory type,
 * or whose release has no pack or no grammar file, is not found.
 */
export function directoryPackSource(options: DirectoryPackSourceOptions = {}): GrammarSource {
  const roots = options.roots ?? directoryPackRoots();
  const files = options.files ?? nodePackFiles;
  const packs = new Map<string, string | undefined>();
  const grammars = new Map<string, GrammarDocument | undefined>();
  const load = (messageType: string): GrammarDocument | undefined => {
    if (grammars.has(messageType)) return grammars.get(messageType);
    const release = directoryRelease(messageType);
    let doc: GrammarDocument | undefined;
    if (release !== undefined) {
      if (!packs.has(release)) packs.set(release, findDirectoryPack(release, roots, files));
      const dir = packs.get(release);
      const file = dir === undefined ? undefined : join(dir, `${messageType}.json`);
      if (file !== undefined && files.exists(file)) doc = parseGrammar(files.read(file), 'json');
    }
    grammars.set(messageType, doc);
    return doc;
  };
  return (editype, messageType, version) => {
    if (editype !== 'edifact') return undefined;
    const doc = load(messageType);
    if (doc === undefined || doc.messageType !== messageType) return undefined;
    return version === undefined || doc.version === version ? doc : undefined;
  };
}
