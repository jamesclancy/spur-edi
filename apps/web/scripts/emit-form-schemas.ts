// Usage: pnpm --filter @spur/web run codegen (after GraphQL Codegen)
// Writes src/generated/form-schemas.json: channel and envelope settings as JSON Schema for
// SchemaForm (REQ-WEB-009). Git-ignored; rebuilt before typecheck, test and build.
import { mkdirSync, writeFileSync } from 'node:fs';
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import { buildFormSchemas } from '../src/lib/form-schemas.ts';
import { createFormRegistry } from './form-registry.ts';

const out = new URL('../src/generated/', import.meta.url);
mkdirSync(out, { recursive: true });
const schemas = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});
writeFileSync(new URL('form-schemas.json', out), `${JSON.stringify(schemas, null, 2)}\n`);
process.stdout.write(`Form schemas: ${schemas.channels.length} channel forms\n`);
