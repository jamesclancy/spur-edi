import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Editype } from '@spur/domain';
import {
  type GrammarDocument,
  type GrammarFormat,
  type GrammarSource,
  grammarSource,
  parseGrammar,
} from '@spur/grammar';

// The grammars `spur mapping test` resolves against: the folder's own `grammars/`, then the shared
// packs of @spur/grammar-packs (WP-205). SPEC-Q-242: the generated UN/EDIFACT D.96A pack comes
// before the sample grammars, so a message type both hold resolves to the full directory.

/** The grammar format of a file name, or null for a file that is not a grammar. */
export function grammarFormat(file: string): GrammarFormat | null {
  if (/\.ya?ml$/i.test(file)) return 'yaml';
  if (/\.json$/i.test(file)) return 'json';
  return null;
}

const packDir = (path: string): string =>
  dirname(fileURLToPath(import.meta.resolve(`@spur/grammar-packs/${path}`)));

interface SampleEntry {
  path: string;
  editype: string;
  messageType: string;
  format: GrammarFormat;
}

/**
 * The shared packs as a grammar source. Files are read on first lookup of their message type, so
 * a run reads only the grammars its mapping uses.
 */
export function packSource(): GrammarSource {
  const d96a = packDir('edifact/D96A/manifest.json');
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
    const file = join(d96a, `${messageType}.json`);
    if (editype === 'edifact' && /^[A-Za-z0-9_]+$/.test(messageType) && existsSync(file)) {
      docs.push(parseGrammar(readFileSync(file, 'utf8'), 'json'));
    } else {
      for (const s of manifest.samples) {
        if (s.editype === editype && s.messageType === messageType) {
          docs.push(parseGrammar(readFileSync(join(samples, s.path), 'utf8'), s.format));
        }
      }
    }
    cache.set(key, docs);
    return docs;
  };
  return (editype, messageType, version) =>
    grammarSource(load(editype, messageType))(editype, messageType, version);
}

/** Parses every grammar file of a folder (not recursive), sorted by file name. */
export function readGrammarFolder(dir: string): GrammarDocument[] {
  return readdirSync(dir)
    .sort()
    .flatMap((file) => {
      const format = grammarFormat(file);
      return format === null ? [] : [parseGrammar(readFileSync(join(dir, file), 'utf8'), format)];
    });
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
