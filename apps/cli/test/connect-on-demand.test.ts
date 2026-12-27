// WP-718 review: `spur run` without an injected `connect` hands its warning sink to
// `connectLocalStack`, so `--json` holds on the real path too.
import { SpurError } from '@spur/domain';
import type { LogSink } from '@spur/engine';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../src/main.ts';

const connectLocalStack = vi.hoisted(() =>
  vi.fn(async (_env: Record<string, string | undefined>, log?: LogSink) => {
    log?.warn('worker.as2_stub_unavailable', { variable: 'SPUR_AS2_STUB_DIR', code: 'ENOENT' });
    throw new SpurError('CONFIG_INVALID', 'stack down');
  }),
);
vi.mock('../src/connect.ts', () => ({ connectLocalStack }));

async function spur(args: string[]) {
  let out = '';
  let err = '';
  const code = await main(args, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
  });
  return { code, out, err };
}

describe('spur run on the real connect path (WP-718)', () => {
  it('REQ-CON-008 WP-718 AC2 without --json the warning reaching connectLocalStack prints one readable line', async () => {
    connectLocalStack.mockClear();
    const result = await spur(['run', 'r-1']);
    expect(connectLocalStack).toHaveBeenCalledTimes(1);
    expect(connectLocalStack.mock.calls[0]?.[0]).toBe(process.env);
    const lines = result.err.split('\n');
    expect(lines[0]).toBe('warning: worker.as2_stub_unavailable (ENOENT)');
    expect(lines[1]).toBe('spur: could not reach the local stack: CONFIG_INVALID: stack down');
    expect(result.code).toBe(1);
  });

  it('REQ-CON-008 WP-718 AC2 with --json the warning reaching connectLocalStack prints one JSON line', async () => {
    connectLocalStack.mockClear();
    const result = await spur(['run', 'r-1', '--json']);
    expect(connectLocalStack).toHaveBeenCalledTimes(1);
    const [first] = result.err.split('\n');
    expect(JSON.parse(first ?? '')).toEqual({
      level: 'warn',
      message: 'worker.as2_stub_unavailable',
      variable: 'SPUR_AS2_STUB_DIR',
      code: 'ENOENT',
    });
    expect(result.code).toBe(1);
  });
});
