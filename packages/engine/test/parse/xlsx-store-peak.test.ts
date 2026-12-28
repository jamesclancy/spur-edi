// WP-705 review round 3 (S6, SPEC-Q-939): the xlsx text cap weighs cell text by what it costs as
// stored JSON in UTF-8, so no content can make a stored tree outgrow the 1,024 MiB `process`
// Lambda. Each case parses a 32,767-character shared string referenced by 2,100 rows and stores
// the tree through the parse stage's real `appendTree`, in a fresh node process
// (test/parse/xlsx-store-peak-child.ts) that reports its resident set growth. The test lives here,
// not in edi-core, because edi-core may not import the engine.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CHILD = fileURLToPath(new URL('./xlsx-store-peak-child.ts', import.meta.url));
/** 64 MiB of stored text is held twice (JSON string, UTF-8 Buffer), plus the tree and slack. */
const BUDGET_MIB = 160;

function run(kind: string): { growthMib: number; stored: boolean; stopped: boolean } {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const node = [process.execPath, '--expose-gc', CHILD, kind];
  // At the lowest priority, so the child does not slow the suites running beside it.
  const [command, ...args] = process.platform === 'win32' ? node : ['nice', '-n', '19', ...node];
  const child = spawnSync(command as string, args, { encoding: 'utf8', env, maxBuffer: 1 << 20 });
  expect(child.status, child.stderr.slice(-2000)).toBe(0);
  return JSON.parse(child.stdout);
}

describe('WP-705 xlsx stored tree memory', { timeout: 120_000 }, () => {
  it.each(['control', 'quote', 'euro', 'ascii'])(
    'S6 SPEC-Q-939 a shared string of %s characters in 2,100 rows stores within budget',
    (kind) => {
      const result = run(kind);
      expect(result.stopped).toBe(true);
      expect(result.stored).toBe(true);
      expect(result.growthMib).toBeLessThan(BUDGET_MIB);
    },
  );
});
