// Rewrites persisted-documents.json from src/documents.ts (WP-608d, REQ-API-006): the manifest
// the staging API is to trust for the runner's own operations.
import { writeFile } from 'node:fs/promises';
import { persistedManifest } from '../src/documents.ts';

await writeFile(
  new URL('../persisted-documents.json', import.meta.url),
  `${JSON.stringify(persistedManifest(), null, 2)}\n`,
);
