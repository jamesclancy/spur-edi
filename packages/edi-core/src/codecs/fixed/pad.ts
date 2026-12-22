// Padding and alignment of fixed-width values (section 9 `pad`, `align`): removed on read, applied
// on write. Lengths count characters (code points), not bytes or UTF-16 code units.
import type { DecimalMark } from '@spur/grammar';
import { formatNumeric, parseNumeric } from '../../decimal/index.ts';
import type { Slot } from './layout.ts';

/** Number of characters (code points) in `text`. */
export const charLength = (text: string): number => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

const isNumeric = (slot: Slot): slot is Slot & { type: 'N' | 'R' } =>
  slot.type === 'N' || slot.type === 'R';

/** A right-aligned numeric field padded with zeros: the sign goes before the zeros. */
const zeroFilled = (slot: Slot): boolean =>
  isNumeric(slot) && slot.pad === '0' && slot.align === 'right';

/**
 * The value of a field from its column text: `undefined` when the text is blank (spaces only) or
 * nothing but padding. A left-aligned field loses trailing pad characters, a right-aligned one
 * leading pad characters. In a zero-filled numeric field the zeros after a sign go too, and one
 * zero stays before the decimal mark or when the value is zero, so `000` reads as `0`.
 */
export function stripValue(slot: Slot, text: string, mark: DecimalMark): string | undefined {
  if (/^ *$/.test(text)) return undefined;
  if (zeroFilled(slot)) {
    const match = /^([+-]?)(0*)(.*)$/s.exec(text) as RegExpExecArray;
    const [, sign = '', zeros = '', rest = ''] = match;
    if (zeros === '' && sign === '') return text;
    return rest === '' || rest.startsWith(mark) ? `${sign}0${rest}` : `${sign}${rest}`;
  }
  let start = 0;
  let end = text.length;
  if (slot.align === 'right') while (start < end && text[start] === slot.pad) start++;
  else while (end > start && text[end - 1] === slot.pad) end--;
  return start === end ? undefined : text.slice(start, end);
}

export interface FilledValue {
  /** The column text, exactly `slot.length` characters; blank (spaces) when the value is too long. */
  readonly text: string;
  /** Why the value could not be written: `tooLong` or `badNumber`. */
  readonly problem?: 'tooLong' | 'badNumber';
}

/**
 * The column text of a value: numbers formatted through the WP-103 helpers, then padded with the
 * field's pad character on the side `align` leaves free. A value longer than the field is never
 * truncated: the column is left blank and `tooLong` returned.
 */
export function fillValue(slot: Slot, value: string, mark: DecimalMark): FilledValue {
  let text = value;
  let problem: FilledValue['problem'];
  if (isNumeric(slot)) {
    const spec = {
      ...(slot.decimals === undefined ? {} : { decimals: slot.decimals }),
      decimalMark: mark,
    };
    try {
      text = formatNumeric(slot.type, parseNumeric(slot.type, value, spec), spec);
    } catch {
      // Written as given; the issue names the field, never the value.
      problem = 'badNumber';
    }
  }
  const length = charLength(text);
  if (length > slot.length) return { text: ' '.repeat(slot.length), problem: 'tooLong' };
  const padding = slot.pad.repeat(slot.length - length);
  let filled: string;
  if (zeroFilled(slot) && /^[+-]/.test(text)) {
    filled = `${text[0]}${padding}${text.slice(1)}`;
  } else {
    filled = slot.align === 'right' ? `${padding}${text}` : `${text}${padding}`;
  }
  return problem === undefined ? { text: filled } : { text: filled, problem };
}
