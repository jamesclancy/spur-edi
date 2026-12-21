import { SpurError } from '@spur/domain';
import type { AttributeValue, Item } from '../item-table.ts';

/** Inline trees and error details above this size must be S3 pointers (REQ-TRK-004). */
export const INLINE_LIMIT_BYTES = 4 * 1024;
/** Items stay under 100 KB (REQ-TRK-004); DynamoDB's own limit is 400 KB. */
export const ITEM_LIMIT_BYTES = 100 * 1024;

const utf8 = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Size of a value by DynamoDB's item-size rules (strings by UTF-8 bytes, numbers by digits). */
export function attributeSize(value: AttributeValue): number {
  if (value === null || typeof value === 'boolean') return 1;
  if (typeof value === 'string') return utf8(value);
  if (typeof value === 'number' || typeof value === 'bigint') {
    const digits = value.toString().replace(/[-.]/g, '').replace(/^0+/, '').length;
    return Math.ceil(Math.max(digits, 1) / 2) + 1;
  }
  if (Array.isArray(value)) {
    return 3 + value.reduce<number>((sum, v) => sum + 1 + attributeSize(v), 0);
  }
  return 3 + Object.entries(value).reduce((sum, [k, v]) => sum + 1 + utf8(k) + attributeSize(v), 0);
}

/** Size of an item: attribute names plus values. */
export function itemSize(item: Item): number {
  return Object.entries(item).reduce((sum, [k, v]) => sum + utf8(k) + attributeSize(v), 0);
}

/** Bytes of a value serialized as JSON. */
export function jsonSize(value: unknown): number {
  return utf8(JSON.stringify(value) ?? '');
}

/** Rejects an inline tree or error detail over 4 KB (REQ-TRK-004). */
export function assertInline(field: string, value: unknown): void {
  if (value === undefined) return;
  const size = jsonSize(value);
  if (size > INLINE_LIMIT_BYTES) {
    throw new SpurError(
      'CONFIG_INVALID',
      `${field} is ${size} bytes inline; over ${INLINE_LIMIT_BYTES} bytes it must be an S3 pointer`,
      { details: { field, size, limit: INLINE_LIMIT_BYTES } },
    );
  }
}

/** Rejects an item over 100 KB (REQ-TRK-004). */
export function assertItemSize(item: Item): Item {
  const size = itemSize(item);
  if (size > ITEM_LIMIT_BYTES) {
    throw new SpurError('CONFIG_INVALID', `Tracking item is ${size} bytes; the cap is 100 KB`, {
      details: { size, limit: ITEM_LIMIT_BYTES },
    });
  }
  return item;
}
