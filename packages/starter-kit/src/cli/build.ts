// Usage: pnpm --filter @spur/starter-kit build. Writes dist/spur-starter-kit.zip (WP-909).
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildStarterKit, KIT_ARCHIVE_NAME } from '../build.ts';

const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
mkdirSync(dist, { recursive: true });
const { bytes, manifest } = buildStarterKit();
writeFileSync(`${dist}${KIT_ARCHIVE_NAME}`, bytes);
process.stdout.write(
  `${dist}${KIT_ARCHIVE_NAME}: ${Object.entries(manifest.counts)
    .map(([type, n]) => `${n} ${type}`)
    .join(', ')}\n`,
);
