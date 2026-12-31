import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { envelopeProfileSettingsSchema } from '../src/config/envelope.ts';
import { partnerAttributesSchema } from '../src/config/partner.ts';

// WP-902: every field of the envelope profile variants and the partner attributes carries a
// description (REQ-WEB-009), and adding them changed no validation (REQ-CON-003).

type Json = { [key: string]: unknown };

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The JSON Schema of a schema's input, as the console form reads it (apps/web form-schemas). */
function inputJsonSchema(schema: z.ZodType): Json {
  const def = schema._zod.def as { type: string; in?: z.ZodType; out?: z.ZodType };
  const from = def.in?._zod.def.type;
  if (def.type === 'pipe' && def.out && (from === 'unknown' || from === 'any')) {
    return inputJsonSchema(def.out);
  }
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return json as Json;
}

/** Dotted paths of the fields under `node` that have no non-empty description. */
function undescribedFields(node: unknown, path = ''): string[] {
  if (!isObject(node)) return [];
  const missing: string[] = [];
  for (const [name, field] of Object.entries(isObject(node.properties) ? node.properties : {})) {
    const at = path === '' ? name : `${path}.${name}`;
    const description = isObject(field) ? field.description : undefined;
    if (typeof description !== 'string' || description.trim() === '') missing.push(at);
    missing.push(...undescribedFields(field, at));
  }
  if (node.items !== undefined) missing.push(...undescribedFields(node.items, `${path}[]`));
  if (node.additionalProperties !== undefined) {
    missing.push(...undescribedFields(node.additionalProperties, `${path}{}`));
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const options = node[key];
    if (Array.isArray(options)) {
      options.forEach((option) => {
        missing.push(...undescribedFields(option, path));
      });
    }
  }
  return missing;
}

/** The schema with every description removed, keys sorted, as one string. */
function withoutDescriptions(node: unknown, parentKey = ''): unknown {
  if (Array.isArray(node)) return node.map((item) => withoutDescriptions(item));
  if (!isObject(node)) return node;
  const entries = Object.entries(node)
    // In `properties` a key is a field name, so a field called `description` stays.
    .filter(
      ([key, value]) => parentKey === 'properties' || key !== 'description' || !isString(value),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => [key, withoutDescriptions(value, key)]);
  return Object.fromEntries(entries);
}

const isString = (value: unknown): value is string => typeof value === 'string';

const validationHash = (json: Json): string =>
  createHash('sha256')
    .update(JSON.stringify(withoutDescriptions(json)))
    .digest('hex');

/** Each envelope profile variant by its editype tag, and the partner attributes. */
function schemasUnderTest(): Record<string, Json> {
  const union = inputJsonSchema(envelopeProfileSettingsSchema);
  const options = (union.oneOf ?? union.anyOf) as Json[];
  const out: Record<string, Json> = {};
  for (const option of options) {
    const editype = (option.properties as Record<string, Json>).editype?.const;
    out[`envelope:${String(editype)}`] = option;
  }
  out['partner.attributes'] = inputJsonSchema(partnerAttributesSchema);
  return out;
}

/**
 * SHA-256 of each JSON Schema with descriptions removed, taken on main before WP-902 added any
 * description. A change here is a change in validation, which WP-902 must not make. Later
 * validation changes update the hash and say so: `envelope:x12` changed in WP-909a, where
 * `functionalIds` takes any three-character set id and a GS01 with digits (Q-1193).
 */
const BEFORE_WP_902: Record<string, string> = {
  'envelope:x12': '1b9055d7c4cc5d93609c3496a158694ec71845fa7c30c695c560e371eff7d273',
  'envelope:edifact': 'a714997a3b02b37339f869e24858c431a34ded73f52a7e224de17c25df79a6fa',
  'envelope:idoc': 'f3408a72254176bac80e78706e183bababc2ad570bca3af4e6679be977181a29',
  'envelope:tradacoms': 'fd6bc5a238f9970a8e5071463adeba3810c16170f42f54903f07817c239e2e5c',
  'partner.attributes': '66c536a9e4b4269db79bb05fef9a6dcd2ac0ecafe977ac18fe6c2799dc12f6e1',
};

describe('settings schema descriptions (WP-902)', () => {
  const schemas = schemasUnderTest();

  it('WP-902 AC1 REQ-WEB-009 covers the four envelope variants and the partner attributes', () => {
    expect(Object.keys(schemas).sort()).toEqual([
      'envelope:edifact',
      'envelope:idoc',
      'envelope:tradacoms',
      'envelope:x12',
      'partner.attributes',
    ]);
  });

  it.each(Object.keys(schemas))(
    'WP-902 AC1 REQ-WEB-009 every field of %s has a description',
    (key) => {
      expect(undescribedFields(schemas[key])).toEqual([]);
    },
  );

  it.each(Object.keys(schemas))(
    'WP-902 AC2 REQ-CON-003 %s validates as before once descriptions are removed',
    (key) => {
      expect(validationHash(schemas[key] as Json)).toBe(BEFORE_WP_902[key]);
    },
  );

  it('WP-902 AC2 the description stripper keeps a field named description', () => {
    const json = { description: 'x', properties: { description: { type: 'string' } } };
    expect(withoutDescriptions(json)).toEqual({ properties: { description: { type: 'string' } } });
  });

  it('WP-902 AC1 the walker reports fields without a description, nested and in unions', () => {
    const json = {
      properties: {
        a: { description: 'A', properties: { b: { type: 'string' } } },
        c: { description: ' ', items: { properties: { d: { description: 'D' } } } },
        e: { description: 'E', oneOf: [{ properties: { f: {} } }] },
      },
    };
    expect(undescribedFields(json)).toEqual(['a.b', 'c', 'e.f']);
  });

  it('WP-902 AC3 envelope fields name the element they fill', () => {
    const x12 = schemas['envelope:x12']?.properties as Record<string, Json>;
    expect(x12.senderId?.description).toMatch(/ISA06/);
    const edifact = schemas['envelope:edifact']?.properties as Record<string, Json>;
    expect(edifact.syntaxIdentifier?.description).toMatch(/UNB/);
    const tradacoms = schemas['envelope:tradacoms']?.properties as Record<string, Json>;
    expect(tradacoms.receiver?.description).toMatch(/STX/);
    const idoc = schemas['envelope:idoc']?.properties as Record<string, Json>;
    expect(idoc.messageType?.description).toMatch(/MESTYP/);
  });
});
