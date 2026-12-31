import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { fetchSources, importPack, readManifest, releaseMetadata } from '../index.ts';
import { cliArgs } from './args.ts';

// Usage: fetch-import --release D96A [--out <dir>]
// Downloads the directory into tools/edifact-importer/.cache/<release> (git-ignored), checks
// every file against the pack's manifest or the release's published checksums and refuses a
// difference, then imports it through discovery, by default into the git-ignored
// packages/grammar-packs/edifact/<release> (Q-1095). --release says what to download.
const args = z
  .object({ release: z.string().min(1), out: z.string().optional() })
  .parse(cliArgs({ release: { type: 'string' }, out: { type: 'string' } }));

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const config = releaseMetadata(args.release);
const outDir = args.out
  ? resolve(process.env.INIT_CWD ?? process.cwd(), args.out)
  : resolve(root, 'packages/grammar-packs/edifact', config.id);
const cacheDir = resolve(root, 'tools/edifact-importer/.cache', config.id);

try {
  const sources = await fetchSources({
    config,
    cacheDir,
    expected: readManifest(outDir)?.source.files ?? config.sources,
  });
  const result = importPack({ sourceDir: cacheDir, sources, outDir, release: config.id });
  console.log(`wrote ${result.files} files to ${outDir}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
