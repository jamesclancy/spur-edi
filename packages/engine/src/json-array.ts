import type { ByteRange, Issue } from '@spur/edi-core';
import { contentStart } from './sniff.ts';

export const isJsonArray = (bytes: Uint8Array): boolean => bytes[contentStart(bytes)] === 0x5b; // [

/**
 * The issue for the first element that is not valid JSON, or undefined. Elements are read one at a
 * time and dropped.
 *
 * SPEC-Q-275: one such element makes the array malformed and fails the file. `jsonArrayRanges` tracks
 * only strings and nesting, so a stray quote can move every boundary after it.
 */
export function invalidElement(
  bytes: Uint8Array,
  elements: readonly ByteRange[],
): Issue | undefined {
  // With `ignoreBOM` a byte order mark stays in the text, where JSON does not allow one.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (const [index, { start, end }] of elements.entries()) {
    try {
      JSON.parse(decoder.decode(bytes.subarray(start, end)));
    } catch {
      return {
        code: 'PARSE_SYNTAX',
        severity: 'error',
        message: `Element ${index + 1} of the JSON array, at byte ${start}, is not valid JSON`,
        offset: start,
      };
    }
  }
  return undefined;
}
