import { SpurError } from '@spur/domain';
import iconv from 'iconv-lite';
import {
  UNOA_REPERTOIRE,
  UNOB_REPERTOIRE,
  X12_BASIC_REPERTOIRE,
  X12_EXTENDED_REPERTOIRE,
} from './repertoire.ts';

/** A charset a codec can read and write: an iconv-lite encoding plus an optional repertoire. */
export interface Charset {
  /** The name it was resolved from, normalised (for example `UNOC` or `ISO-8859-1`). */
  readonly id: string;
  /** iconv-lite encoding name. */
  readonly encoding: string;
  /** When set, only these characters may be written, whatever the encoding can carry. */
  readonly repertoire?: ReadonlySet<string>;
}

interface Entry {
  readonly encoding: string | null;
  readonly repertoire?: ReadonlySet<string>;
  readonly note?: string;
}

/** UN/EDIFACT syntax identifiers (data element 0001) and the X12 character sets. */
export const CHARSET_TABLE: Readonly<Record<string, Entry>> = {
  UNOA: { encoding: 'ascii', repertoire: UNOA_REPERTOIRE },
  UNOB: { encoding: 'ascii', repertoire: UNOB_REPERTOIRE },
  UNOC: { encoding: 'iso-8859-1' },
  UNOD: { encoding: 'iso-8859-2' },
  UNOE: { encoding: 'iso-8859-5' },
  UNOF: { encoding: 'iso-8859-7' },
  UNOG: { encoding: 'iso-8859-3' },
  UNOH: { encoding: 'iso-8859-4' },
  UNOI: { encoding: 'iso-8859-6' },
  UNOJ: { encoding: 'iso-8859-8' },
  UNOK: { encoding: 'iso-8859-9' },
  UNOW: { encoding: 'utf-8' },
  // SPEC-Q-114: UNOX uses ISO 2022 code extension, which iconv-lite does not provide.
  UNOX: { encoding: null, note: 'ISO 2022 code extension is not supported (Q-114)' },
  // SPEC-Q-115: UNOY (ISO 10646-1 without code extension) is read as UCS-4 big-endian.
  UNOY: { encoding: 'utf-32be' },
  'X12-BASIC': { encoding: 'ascii', repertoire: X12_BASIC_REPERTOIRE },
  'X12-EXTENDED': { encoding: 'ascii', repertoire: X12_EXTENDED_REPERTOIRE },
};

export const EDIFACT_SYNTAX_IDS = [
  'UNOA',
  'UNOB',
  'UNOC',
  'UNOD',
  'UNOE',
  'UNOF',
  'UNOG',
  'UNOH',
  'UNOI',
  'UNOJ',
  'UNOK',
  'UNOW',
  'UNOX',
  'UNOY',
] as const;

export const X12_CHARSETS = ['X12-BASIC', 'X12-EXTENDED'] as const;

export const UTF8: Charset = { id: 'UTF-8', encoding: 'utf-8' };

/**
 * Resolves a grammar `syntax.charset`, an XML prolog encoding or an encoding name.
 * No name means UTF-8 (REQ-GRM-009).
 */
export function resolveCharset(name?: string | Charset): Charset {
  if (name === undefined) return UTF8;
  if (typeof name !== 'string') return name;
  const id = name.trim().toUpperCase();
  const entry = CHARSET_TABLE[id];
  if (entry) {
    if (entry.encoding === null) {
      throw new SpurError('GRAMMAR_INVALID', `Charset ${id} is not supported: ${entry.note}`, {
        details: { charset: id },
      });
    }
    return entry.repertoire
      ? { id, encoding: entry.encoding, repertoire: entry.repertoire }
      : { id, encoding: entry.encoding };
  }
  if (id !== '' && iconv.encodingExists(id)) return { id, encoding: id.toLowerCase() };
  throw new SpurError('GRAMMAR_INVALID', `Unknown charset ${JSON.stringify(name)}`, {
    details: { charset: name },
  });
}
