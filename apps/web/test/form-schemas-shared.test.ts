import { readFileSync } from 'node:fs';
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import * as shared from '@spur/form-schemas';
import { createFormRegistry as sharedRegistry } from '@spur/form-schemas/registry';
import { describe, expect, it } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import * as consoleForms from '../src/lib/form-schemas';

// WP-903 deliverable 1: the conversion moved to @spur/form-schemas, which the guide's generated
// reference also uses. The console's emitted form-schemas.json must not change.

describe('one form schema conversion for the console and the guide', () => {
  it('WP-903 AC4 the console imports the shared conversion and registry, not a copy', () => {
    expect(consoleForms.buildFormSchemas).toBe(shared.buildFormSchemas);
    expect(consoleForms.toFormJsonSchema).toBe(shared.toFormJsonSchema);
    expect(consoleForms.partnerFormZod).toBe(shared.partnerFormZod);
    expect(createFormRegistry).toBe(sharedRegistry);
  });

  it('WP-903 AC4 the emitted form-schemas.json is byte-identical to the shared conversion', () => {
    // Written by `codegen` (scripts/emit-form-schemas.ts), which runs before the tests.
    const emitted = readFileSync(new URL('../src/generated/form-schemas.json', import.meta.url));
    const expected = `${JSON.stringify(
      shared.buildFormSchemas(sharedRegistry(), {
        envelopeProfileSettings: envelopeProfileSettingsSchema,
        partnerAttributes: partnerAttributesSchema,
      }),
      null,
      2,
    )}\n`;
    expect(emitted.equals(Buffer.from(expected))).toBe(true);
  });
});
