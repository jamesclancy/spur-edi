// Usage: pnpm --filter @spur/graphql emit
// Writes the schema SDL to apps/api/schema.graphql, the committed contract (WP-008).
import { writeFileSync } from 'node:fs';
import { emitSdl } from '../sdl.ts';
import { SCHEMA_PATH } from './paths.ts';

writeFileSync(SCHEMA_PATH, emitSdl());
process.stdout.write(`Wrote ${SCHEMA_PATH}\n`);
