// Usage: pnpm --filter @spur/cli manifest:update (after `codegen`)
// Copies the generated persisted-document manifest to the committed persisted-documents.json,
// which the API bundle loads (REQ-API-006, WP-607). test/persisted.test.ts fails until it matches.
import { readFileSync, writeFileSync } from 'node:fs';

const generated = new URL('../src/gql/persisted-documents.json', import.meta.url);
const committed = new URL('../persisted-documents.json', import.meta.url);
const manifest = JSON.parse(readFileSync(generated, 'utf8')) as Record<string, string>;
writeFileSync(committed, `${JSON.stringify(manifest, null, 2)}\n`);
