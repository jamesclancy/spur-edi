// A fast-check arbitrary that generates valid section 9 trees from a compiled grammar (WP-112,
// section 17 Property). Trees respect the structure `min`/`max` (repeats capped), field types,
// lengths, decimals, date formats, code lists from an injected fixture, and the grammar's charset,
// including characters that collide with the syntax's separators and so need escaping.
import type {
  EffectiveGrammar,
  Field,
  FieldType,
  RecordDef,
  StructureSequence,
  SubField,
} from '@spur/grammar';
import * as fc from 'fast-check';

/** A field value of the section 9 tree (structurally the same as `FieldValue` in edi-core). */
export type GeneratedValue = string | string[] | { [subField: string]: string };

/** A node of the section 9 tree (structurally the same as `Node` in edi-core). */
export interface GeneratedNode {
  rec: string;
  f: Record<string, GeneratedValue>;
  c?: GeneratedNode[];
}

/** Fields by id of one record. */
export type GeneratedFields = Record<string, GeneratedValue>;

export interface TreeFromGrammarOptions {
  /** Code values by code list id; fields whose list is missing get generated `ID`-style codes. */
  readonly codeLists?: Readonly<Record<string, readonly string[]>>;
  /** Cap on structure repeats beyond `min` and on field repetitions. Default 3. */
  readonly maxRepeats?: number;
  /** Cap on generated text length, so trees stay small. Default 12. */
  readonly maxTextLength?: number;
  /** Characters text values are drawn from; defaults to `alphabetFor(grammar)`. */
  readonly alphabet?: string;
  /**
   * Whether text may start or end with a space. Default true; codecs that pad or trim values
   * (fixed-width) treat edge spaces as padding, so their suites turn this off.
   */
  readonly edgeSpaces?: boolean;
  /**
   * Whether `N` and `R` values may carry a leading minus. Default true; fixed-width suites turn it
   * off, since a zero-padded column puts the sign after the padding.
   */
  readonly signed?: boolean;
  /** Fields of these records come from the given arbitraries (envelope segments, for example). */
  readonly records?: Readonly<Record<string, fc.Arbitrary<GeneratedFields>>>;
}

const PRINTABLE_ASCII = Array.from({ length: 0x7f - 0x20 }, (_, i) =>
  String.fromCharCode(0x20 + i),
).join('');
const UNOA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,-()/=\'+:?!"%&*;<>';
const CONTROLS = '\t\n\r';
const LATIN1_EXTRA = 'ÄÖÜäöüßéèñçÅø£§°';
const UNICODE_EXTRA = `${LATIN1_EXTRA}€ŁŒΩЖ中文日本語✓`;

/**
 * Default text alphabet for a grammar's charset: printable ASCII (which holds every common
 * separator, quote and markup character) plus letters the charset can encode beyond ASCII.
 */
export function alphabetFor(grammar: EffectiveGrammar): string {
  const charset = (grammar.grammar.syntax?.charset ?? '').toUpperCase().replace(/[_-]/g, '');
  if (charset === 'UNOA') return UNOA;
  // JSON and XML escape control characters, so tab, line feed and carriage return are fair game.
  const controls = ['json', 'xml'].includes(grammar.grammar.editype) ? CONTROLS : '';
  if (charset === 'UTF8' || charset === 'UNOW' || charset === 'UNOY') {
    return PRINTABLE_ASCII + UNICODE_EXTRA + controls;
  }
  if (charset === 'ISO88591' || charset === 'LATIN1' || charset === 'UNOC') {
    return PRINTABLE_ASCII + LATIN1_EXTRA + controls;
  }
  return PRINTABLE_ASCII + controls;
}

interface Settings {
  readonly codeLists: Readonly<Record<string, readonly string[]>>;
  readonly maxRepeats: number;
  readonly maxText: number;
  readonly alphabet: readonly string[];
  readonly letters: readonly string[];
  readonly edgeSpaces: boolean;
  readonly signed: boolean;
}

/**
 * Generates trees that a codec for the grammar's editype should write and read back unchanged:
 * a root node named after the message type, a node per group instance (Q-029), and record nodes
 * whose fields hold canonical values (no leading zeros, no trailing fraction zeros).
 */
export function treeFromGrammar(
  grammar: EffectiveGrammar,
  options: TreeFromGrammarOptions = {},
): fc.Arbitrary<GeneratedNode> {
  const alphabet = [...(options.alphabet ?? alphabetFor(grammar))];
  const settings: Settings = {
    codeLists: options.codeLists ?? {},
    maxRepeats: options.maxRepeats ?? 3,
    maxText: options.maxTextLength ?? 12,
    alphabet,
    letters: alphabet.filter((ch) => !/\d/.test(ch)),
    edgeSpaces: options.edgeSpaces ?? true,
    signed: options.signed ?? true,
  };
  const records = new Map<string, fc.Arbitrary<GeneratedFields>>();
  const recordArb = (id: string): fc.Arbitrary<GeneratedFields> => {
    let arb = records.get(id);
    if (arb === undefined) {
      arb =
        options.records?.[id] ??
        fieldsArbitrary(grammar, id, grammar.records.get(id) ?? {}, settings);
      records.set(id, arb);
    }
    return arb;
  };
  const sequence = (seq: StructureSequence): fc.Arbitrary<GeneratedNode[]> =>
    fc
      .tuple(
        ...seq.positions.map((position) => {
          const upper = Math.min(position.max, position.min + settings.maxRepeats);
          const one: fc.Arbitrary<GeneratedNode> =
            position.kind === 'record'
              ? recordArb(position.id).map((f) => ({ rec: position.id, f }))
              : sequence(position.children as StructureSequence).map((c) => ({
                  rec: position.id,
                  f: {},
                  c,
                }));
          return fc.array(one, { minLength: position.min, maxLength: upper });
        }),
      )
      .map((parts) => parts.flat());
  return sequence(grammar.structure).map((c) => ({
    rec: grammar.grammar.messageType,
    f: {},
    c,
  }));
}

/** The value a record's id field must hold (CSV record id column, fixed-width id columns). */
function recordIdValue(
  grammar: EffectiveGrammar,
  id: string,
  def: RecordDef,
  field: Field,
  index: number,
): string | undefined {
  const syntax = grammar.grammar.syntax ?? {};
  if (grammar.grammar.editype === 'csv' && syntax.recordIdColumn === index + 1) return id;
  if (
    grammar.grammar.editype === 'fixed' &&
    syntax.recordId !== undefined &&
    field.start === syntax.recordId.start &&
    field.length === syntax.recordId.length
  ) {
    return def.recordId ?? id;
  }
  return undefined;
}

function fieldsArbitrary(
  grammar: EffectiveGrammar,
  id: string,
  def: RecordDef,
  base: Settings,
): fc.Arbitrary<GeneratedFields> {
  const settings = unescapable(grammar, base, 'all');
  const entries = (def.fields ?? []).map((field, index) => {
    const fixedValue = recordIdValue(grammar, id, def, field, index);
    let value: fc.Arbitrary<GeneratedValue>;
    if (fixedValue !== undefined) value = fc.constant(fixedValue);
    else if (field.composite !== undefined) {
      value = compositeArbitrary(field.composite, unescapable(grammar, settings, 'component'));
    } else {
      const inner =
        (field.repeat ?? 1) > 1 ? unescapable(grammar, settings, 'repetition') : settings;
      value = repeated(field, simpleValue(field, field.type, inner), settings);
    }
    const present = fixedValue !== undefined || field.req === true;
    return [field.id, present ? value : fc.option(value, { nil: undefined })] as const;
  });
  return fc.tuple(...entries.map(([, arb]) => arb)).map((values) => {
    const out: GeneratedFields = {};
    values.forEach((value, i) => {
      if (value !== undefined) out[entries[i]?.[0] as string] = value;
    });
    return out;
  });
}

/**
 * Separators a value cannot hold because the syntax has no way to escape them: X12 has no release
 * character, and CSV quotes whole columns only, so a component or repetition separator inside a
 * component or repetition cannot be escaped. Codecs report such values; they are not generated.
 */
function unescapable(
  grammar: EffectiveGrammar,
  settings: Settings,
  separator: 'component' | 'repetition' | 'all',
): Settings {
  const seps = grammar.grammar.syntax?.separators ?? {};
  let chars: (string | undefined)[] = [];
  if (grammar.grammar.editype === 'x12' && separator === 'all') chars = Object.values(seps);
  else if (grammar.grammar.editype === 'csv' && separator !== 'all') chars = [seps[separator]];
  const banned = new Set(chars.filter((ch): ch is string => ch !== undefined));
  if (banned.size === 0) return settings;
  return {
    ...settings,
    alphabet: settings.alphabet.filter((ch) => !banned.has(ch)),
    letters: settings.letters.filter((ch) => !banned.has(ch)),
  };
}

function repeated(
  field: SubField,
  one: fc.Arbitrary<string>,
  settings: Settings,
): fc.Arbitrary<GeneratedValue> {
  const max = Math.min(field.repeat ?? 1, settings.maxRepeats);
  // A repeatable field reads back as a list, even with one repetition.
  if ((field.repeat ?? 1) < 2) return one;
  return fc.array(one, { minLength: 1, maxLength: Math.max(max, 1) });
}

function compositeArbitrary(
  subs: readonly SubField[],
  settings: Settings,
): fc.Arbitrary<GeneratedValue> {
  const parts = subs.map((sub) => {
    const value = simpleValue(sub, sub.type, settings);
    return sub.req === true ? value : fc.option(value, { nil: undefined });
  });
  return fc
    .tuple(...parts)
    .filter((values) => values.some((v) => v !== undefined))
    .map((values) => {
      const out: Record<string, string> = {};
      values.forEach((value, i) => {
        if (value !== undefined) out[subs[i]?.id as string] = value;
      });
      return out;
    });
}

/** Length bounds of a field: `min`/`max`, else the fixed-width `length`, capped. */
function lengthBounds(field: SubField, cap: number): { min: number; max: number } {
  const declared = field.max ?? field.length ?? cap;
  const min = Math.max(field.min ?? 1, 1);
  return { min, max: Math.max(min, Math.min(declared, Math.max(cap, min))) };
}

function simpleValue(field: SubField, type: FieldType, settings: Settings): fc.Arbitrary<string> {
  const { min, max } = lengthBounds(field, settings.maxText);
  const list = field.codes === undefined ? undefined : settings.codeLists[field.codes];
  if (list !== undefined && list.length > 0) return fc.constantFrom(...list);
  switch (type) {
    case 'N':
      // `N` with implied decimals is an integer in the tree; decimals only change how it reads.
      return sign(digits(min, max), settings);
    case 'R':
      return sign(decimal(min, max, field.decimals), settings);
    case 'DT':
      return dateTime(field.format ?? 'CCYYMMDD');
    case 'TM':
      return dateTime(field.format ?? 'HHmm');
    case 'A':
      return text(settings.letters, min, max, settings.edgeSpaces);
    case 'ID':
      return text([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'], min, max, false);
    default:
      return text(settings.alphabet, min, max, settings.edgeSpaces);
  }
}

/** A leading minus on some non-zero values, when the settings allow signs. */
function sign(value: fc.Arbitrary<string>, settings: Settings): fc.Arbitrary<string> {
  if (!settings.signed) return value;
  return fc
    .tuple(fc.boolean(), value)
    .map(([negative, v]) => (negative && /[1-9]/.test(v) ? `-${v}` : v));
}

/** Digit strings of `min` to `max` digits, the first one non-zero. */
function digits(min: number, max: number): fc.Arbitrary<string> {
  return fc
    .tuple(
      fc.constantFrom(...'123456789'),
      fc.array(fc.constantFrom(...'0123456789'), { minLength: min - 1, maxLength: max - 1 }),
    )
    .map(([head, tail]) => head + tail.join(''));
}

/**
 * Canonical decimals: no leading integer zeros; with `decimals` set, exactly that many places
 * (serialization formats numbers per field type, REQ-GRM-010), else up to three places and no
 * trailing zero. At most `max` digits.
 */
function decimal(min: number, max: number, decimals: number | undefined): fc.Arbitrary<string> {
  const integer = digits(min, max);
  if (decimals === 0 || max < 2) return integer;
  const places = (p: number): fc.Arbitrary<string> =>
    fc
      .tuple(
        p === max ? fc.constant('0') : fc.oneof(fc.constant('0'), digits(1, max - p)),
        fc.array(fc.constantFrom(...'0123456789'), { minLength: p - 1, maxLength: p - 1 }),
        fc.constantFrom(...(decimals === undefined ? '123456789' : '0123456789')),
      )
      .map(([int, mid, last]) => `${int}.${mid.join('')}${last}`)
      .filter((v) => v.replace(/\D/g, '').length >= min);
  if (decimals !== undefined) return places(Math.min(decimals, max - 1));
  return fc.oneof(integer, fc.integer({ min: 1, max: Math.min(3, max - 1) }).chain(places));
}

/**
 * Values matching a Q-034 date or time format, days capped at 28 so every month is valid. An
 * optional part in brackets (Q-223) is present or left out; `dd` is hundredths of a second.
 */
function dateTime(format: string): fc.Arbitrary<string> {
  const texts = [...format.matchAll(/CCYY|YY|MM|DD|HH|mm|SS|dd|\[|\]|[^A-Za-z[\]]+|[A-Za-z]/g)];
  let pos = 0;
  const pad = (width: number) => (n: number) => String(n).padStart(width, '0');
  const token = (part: string): fc.Arbitrary<string> => {
    switch (part) {
      case 'CCYY':
        return fc.integer({ min: 1950, max: 2099 }).map(pad(4));
      case 'YY':
      case 'dd':
        return fc.integer({ min: 0, max: 99 }).map(pad(2));
      case 'MM':
        return fc.integer({ min: 1, max: 12 }).map(pad(2));
      case 'DD':
        return fc.integer({ min: 1, max: 28 }).map(pad(2));
      case 'HH':
        return fc.integer({ min: 0, max: 23 }).map(pad(2));
      case 'mm':
      case 'SS':
        return fc.integer({ min: 0, max: 59 }).map(pad(2));
      default:
        return fc.constant(part);
    }
  };
  // Reads a sequence up to the matching `]` (or the end).
  const sequence = (): fc.Arbitrary<string> => {
    const parts: fc.Arbitrary<string>[] = [];
    while (pos < texts.length && texts[pos]?.[0] !== ']') {
      const part = texts[pos++]?.[0] as string;
      if (part === '[') {
        const inner = sequence();
        pos++; // the closing bracket
        parts.push(fc.oneof(fc.constant(''), inner));
      } else {
        parts.push(token(part));
      }
    }
    return fc.tuple(...parts).map((values) => values.join(''));
  };
  return sequence();
}

function text(
  alphabet: readonly string[],
  min: number,
  max: number,
  edgeSpaces: boolean,
): fc.Arbitrary<string> {
  const edgeChars = edgeSpaces ? alphabet : alphabet.filter((ch) => ch !== ' ');
  const char = fc.constantFrom(...alphabet);
  const edge = fc.constantFrom(...edgeChars);
  if (max === 1) return edge;
  return fc
    .tuple(edge, fc.array(char, { minLength: Math.max(min - 2, 0), maxLength: max - 2 }), edge)
    .map(([head, middle, tail]) => head + middle.join('') + tail)
    .chain((value) =>
      // Strings of exactly one character still respect `min` = 1.
      min <= 1 ? fc.constantFrom(value, value.slice(0, 1)) : fc.constant(value),
    );
}
