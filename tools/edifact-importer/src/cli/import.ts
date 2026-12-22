import { resolve } from 'node:path';
import { z } from 'zod';
import { importPack, releaseConfig } from '../index.ts';
import { cliArgs } from './args.ts';

// Usage: import --release D96A --source <dir> --out <dir> [--accept-sources]
// Reads the UNECE directory files in <dir> (as published: TRMD.ZIP, TRSD.ZIP, ...), checks
// them against <out>/manifest.json when one exists, and regenerates the pack in <out>.
const args = z
  .object({
    release: z.string().min(1),
    source: z.string().min(1),
    out: z.string().min(1),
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
const result = importPack({
  config: releaseConfig(args.release),
  sourceDir: resolve(base, args.source),
  outDir: resolve(base, args.out),
  acceptSources: args['accept-sources'],
});
console.log(
  `wrote ${result.files} files: ${result.manifest.messages.length} grammars, ` +
    `${result.manifest.codeLists.length} code lists, ${result.manifest.cut.length} cut descriptions`,
);
