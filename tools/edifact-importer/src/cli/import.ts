import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { importPack, releaseConfig } from '../index.ts';
import { cliArgs } from './args.ts';

// Usage: import --release D96A --source <dir> [--out <dir>] [--accept-sources]
// Reads the UNECE directory files in <dir> (as published: TRMD.ZIP, TRSD.ZIP, ...), checks
// them against <out>/manifest.json when one exists (else the release's known checksums), and
// generates the pack in <out>; by default the git-ignored packages/grammar-packs/edifact/<release>
// (Q-1095: generated packs are never committed).
const args = z
  .object({
    release: z.string().min(1),
    source: z.string().min(1),
    out: z.string().min(1).optional(),
    'accept-sources': z.boolean().default(false),
  })
  .parse(
    cliArgs({
      release: { type: 'string' },
      source: { type: 'string' },
      out: { type: 'string' },
      'accept-sources': { type: 'boolean' },
    }),
  );

// pnpm --filter runs scripts in the package folder; resolve paths against the caller's folder.
const base = process.env.INIT_CWD ?? process.cwd();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const config = releaseConfig(args.release);
const outDir = args.out
  ? resolve(base, args.out)
  : resolve(root, 'packages/grammar-packs/edifact', config.id);
const result = importPack({
  config,
  sourceDir: resolve(base, args.source),
  outDir,
  acceptSources: args['accept-sources'],
});
console.log(
  `wrote ${result.files} files to ${outDir}: ${result.manifest.messages.length} grammars, ` +
    `${result.manifest.codeLists.length} code lists, ${result.manifest.cut.length} cut descriptions`,
);
