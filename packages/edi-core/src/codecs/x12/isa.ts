// The fixed-width X12 interchange header (REQ-GRM-008). ISA is the one X12 segment whose elements
// have fixed widths, so its byte layout defines the separators of the whole interchange: the
// element separator is the fourth character, the component separator is ISA16 and the segment
// terminator is the character after ISA16. The layout is X12 syntax, not licensed content.

/** Widths of ISA01 to ISA16. */
export const ISA_WIDTHS = [2, 10, 2, 10, 2, 15, 2, 15, 6, 4, 1, 5, 9, 1, 1, 1] as const;

/** `ISA` plus 16 separated elements, without the segment terminator: 105 characters. */
export const ISA_BODY_LENGTH = 3 + ISA_WIDTHS.reduce((sum, w) => sum + 1 + w, 0);

/** Bytes of a whole ISA segment, terminator included: 106. */
export const ISA_LENGTH = ISA_BODY_LENGTH + 1;

/** ISA13 position (1-based) and width. */
export const ISA13 = 13;
/** ISA11: the repetition separator from version 00402 on, a standards identifier before. */
export const ISA11 = 11;
/** ISA12: interchange control version. */
export const ISA12 = 12;
/** ISA16: the component separator. */
export const ISA16 = 16;

/** The separators of an X12 interchange. `repetition` is unset for versions before 00402. */
export interface X12Separators {
  readonly element: string;
  readonly component: string;
  readonly segment: string;
  readonly repetition?: string;
}

/** Defaults for writing when neither options nor the grammar name a separator. */
export const DEFAULT_X12_SEPARATORS: Required<X12Separators> = {
  element: '*',
  component: ':',
  segment: '~',
  repetition: '^',
};

/** True when version `version` (ISA12) defines ISA11 as the repetition separator. */
export function hasRepetitionSeparator(version: string): boolean {
  return /^\d{5}$/.test(version) && version >= '00402';
}

/** 0-based offset of the separator before ISA`n` (1-based) inside the segment. */
export function isaSeparatorOffset(n: number): number {
  let offset = 3;
  for (let i = 0; i < n - 1; i++) offset += 1 + (ISA_WIDTHS[i] as number);
  return offset;
}

export type IsaResult =
  | {
      readonly ok: true;
      readonly separators: X12Separators;
      /** ISA01 to ISA16 exactly as read, padding included. */
      readonly elements: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

const isAlnum = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) ||
  (code >= 0x41 && code <= 0x5a) ||
  (code >= 0x61 && code <= 0x7a);

/** A separator must be one printable or control ASCII byte that is not a letter, digit or space. */
const badSeparator = (code: number): boolean => code >= 0x80 || code === 0x20 || isAlnum(code);

/**
 * Reads the ISA segment at `start`. Fails, without throwing, when the input is shorter than the
 * fixed width, an element separator is not where the layout puts it, or the separators clash.
 */
export function readIsa(input: Uint8Array, start: number): IsaResult {
  if (input.length - start < ISA_LENGTH) {
    return { ok: false, reason: `ISA is shorter than its fixed width of ${ISA_LENGTH} bytes` };
  }
  if (input[start] !== 0x49 || input[start + 1] !== 0x53 || input[start + 2] !== 0x41) {
    return { ok: false, reason: 'The interchange does not start with ISA' };
  }
  const element = input[start + 3] as number;
  const elements: string[] = [];
  for (let n = 1; n <= ISA_WIDTHS.length; n++) {
    const at = start + isaSeparatorOffset(n);
    if (input[at] !== element) {
      return {
        ok: false,
        reason: `ISA element ${n} does not start at its fixed position; the ISA has the wrong length`,
      };
    }
    const width = ISA_WIDTHS[n - 1] as number;
    let text = '';
    for (let i = at + 1; i <= at + width; i++) {
      const code = input[i] as number;
      if (code === element || code >= 0x80) {
        return { ok: false, reason: `ISA element ${n} has the wrong length or a non-ASCII byte` };
      }
      text += String.fromCharCode(code);
    }
    elements.push(text);
  }
  const component = input[start + ISA_BODY_LENGTH - 1] as number;
  const segment = input[start + ISA_BODY_LENGTH] as number;
  const version = elements[ISA12 - 1] as string;
  const repetition = hasRepetitionSeparator(version)
    ? (elements[ISA11 - 1] as string).charCodeAt(0)
    : undefined;
  const used = [element, component, segment, ...(repetition === undefined ? [] : [repetition])];
  if (used.some(badSeparator)) {
    return { ok: false, reason: 'An ISA separator is a letter, digit, space or non-ASCII byte' };
  }
  if (new Set(used).size !== used.length) {
    return { ok: false, reason: 'The ISA separators are not distinct' };
  }
  return {
    ok: true,
    elements,
    separators: {
      element: String.fromCharCode(element),
      component: String.fromCharCode(component),
      segment: String.fromCharCode(segment),
      ...(repetition === undefined ? {} : { repetition: String.fromCharCode(repetition) }),
    },
  };
}
