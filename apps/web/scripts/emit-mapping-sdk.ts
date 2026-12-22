// Usage: pnpm --filter @spur/web run codegen
// Writes src/generated/mapping-sdk.json: the frozen SDK declarations (packages/mapping-sdk
// index.d.ts) as a string, which the mapping studio loads into Monaco as an extra lib (WP-511,
// REQ-GRM-013). Git-ignored; rebuilt before typecheck, test and build.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const entry = new URL(import.meta.resolve('@spur/mapping-sdk'));
const indexDts = readFileSync(new URL('index.d.ts', entry), 'utf8');
const out = new URL('../src/generated/', import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL('mapping-sdk.json', out), `${JSON.stringify({ indexDts })}\n`);
process.stdout.write(`Mapping SDK: ${indexDts.length} characters of declarations\n`);
