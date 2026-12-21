import { SpurError } from '@spur/domain';
import { z } from 'zod';
import type { AttributeValue, Item } from '../item-table.ts';

export const idSchema = z.uuid();
export const textSchema = z.string().min(1);
export const isoSchema = z.iso.datetime();
/** Counter values: DynamoDB numbers come back as number or bigint; the port uses bigint. */
export const bigintSchema = z
  .union([z.bigint(), z.number().int()])
  .transform((v) => (typeof v === 'bigint' ? v : BigInt(v)));
export const intSchema = z
  .union([z.number().int(), z.bigint()])
  .transform((v) => (typeof v === 'number' ? v : Number(v)));

export const blobRefSchema = z.object({
  key: textSchema,
  offset: z.number().int().nonnegative().optional(),
  length: z.number().int().nonnegative().optional(),
});

/** Validates an external input (a port argument) at the boundary. */
export function parseInput<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const problems = result.error.issues.map(
      (i) => `${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new SpurError('CONFIG_INVALID', `Invalid ${what}: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  return result.data;
}

/** Validates a stored item on the way out; a failure means a corrupt or foreign item. */
export function decodeWith<T>(schema: z.ZodType<T>, item: Item, type: string): T {
  const result = schema.safeParse(item);
  if (!result.success) {
    throw new SpurError('INTERNAL', `Corrupt tracking item of type ${type}`, {
      details: {
        type,
        PK: item.PK,
        SK: item.SK,
        problems: result.error.issues.map((i) => i.path.join('.')),
      },
    });
  }
  return result.data;
}

/** Plain JSON copy of a value, as an attribute value; undefined members disappear. */
export function jsonAttribute(value: unknown, field: string): AttributeValue {
  try {
    return JSON.parse(JSON.stringify(value)) as AttributeValue;
  } catch (cause) {
    throw new SpurError('CONFIG_INVALID', `${field} must be plain JSON`, {
      details: { field },
      cause,
    });
  }
}

/** Drops undefined attributes so they are not written. */
export function compact(item: Record<string, AttributeValue | undefined>): Item {
  const out: Item = {};
  for (const [k, v] of Object.entries(item)) if (v !== undefined) out[k] = v;
  return out;
}
