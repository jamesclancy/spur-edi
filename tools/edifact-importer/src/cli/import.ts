import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { importPack } from '../index.ts';
import { cliArgs } from './args.ts';

const USAGE = `Usage: import --source <folder or zip> [--release <id>] [--out <dir>] [--accept-sources]

Reads a UN/EDIFACT directory as UNECE publishes it: a folder of the release's files, or the
release zip itself. Archives inside it are unpacked (nested ones too), and every top-level file
of the folder is read, so files you add next to the download are seen.

Discovery finds the segment, composite, element and message directories (TR.. or ED.. names),
the message files, the code lists (UNCL), the syntax rules (D422_<version>.<release>) and the
service code list (UNSL.<release>) by their names, and works out the release from the message
files. Nothing is guessed: when a part has no candidate, or several, the import stops and says
what it found and what is missing.

  --source          the folder or zip to read (required)
  --release         the release to read, e.g. D01B, when the files hold more than one
  --out             the pack folder; default packages/grammar-packs/edifact/<release>
  --accept-sources  accept files whose checksums differ from the pack's existing manifest

Syntax rules and service code list: some releases ship them only as PDF or not at all (D.01B).
Add the files of a release that has them (for D.01B, D.96A's PART4_D.ZIP and UNSL.ZIP) to the
folder; the manifest records which files supplied them.

Checksums: an existing pack's manifest.json must match unless --accept-sources is given. On a
first import the files are compared with the release's published checksums, when Spur knows
them; a difference or an unknown release is reported and does not stop the import.`;

const raw = cliArgs({
  release: { type: 'string' },
  source: { type: 'string' },
  out: { type: 'string' },
  'accept-sources': { type: 'boolean' },
  help: { type: 'boolean' },
});
if (raw.help === true) {
  console.log(USAGE);
  process.exit(0);
}
const parsed = z
  .object({
    release: z.string().min(1).optional(),
    source: z.string().min(1),
    out: z.string().min(1).optional(),
    'accept-sources': z.boolean().default(false),
  })
  .safeParse(raw);
if (!parsed.success) {
  console.error(USAGE);
  process.exit(2);
}
const args = parsed.data;

// pnpm --filter runs scripts in the package folder; resolve paths against the caller's folder.
const base = process.env.INIT_CWD ?? process.cwd();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
try {
  const result = importPack({
    sourceDir: resolve(base, args.source),
    outDir: args.out
      ? resolve(base, args.out)
      : (release) => resolve(root, 'packages/grammar-packs/edifact', release.id),
    ...(args.release === undefined ? {} : { release: args.release }),
    acceptSources: args['accept-sources'],
  });
  const { manifest } = result;
  console.log(
    `wrote ${result.files} files to ${result.outDir}: ${manifest.release}, ` +
      `${manifest.messages.length} grammars, ${manifest.codeLists.length} code lists, ` +
      `${manifest.cut.length} cut descriptions, ${manifest.skipped?.length ?? 0} skipped messages`,
  );
  console.log(`service segments: ${manifest.source.serviceSegments}`);
  if (result.checksums !== undefined) {
    if (!result.release.known || result.release.sources === undefined)
      console.warn(`no published checksums are known for ${result.release.id}; files not checked`);
    else
      for (const file of result.checksums.filter((c) => c.status !== 'matches'))
        console.warn(`${file.name}: ${file.status} from the published ${result.release.label}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
