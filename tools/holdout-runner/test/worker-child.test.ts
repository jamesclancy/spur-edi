import type { StubMdnMode } from '@spur/channels';
import type { Database } from '@spur/db';
import { describe, expect, it } from 'vitest';
import { AS2_MDN_VARIABLE } from '../src/local/child.ts';
import type { TenantWorker } from '../src/local/target.ts';
import type { WorkerStarterOptions } from '../src/local/worker.ts';
import { runWorkerChild } from '../src/local/worker-child-main.ts';

// WP-717: the worker child's own wiring (review of #395): the MDN modes it gives the worker, and
// the fields of the failures it logs.

const SECRET = 'password=hunter2 at 10.0.0.9:5432';
const pgError = () =>
  Object.assign(new Error(`terminating connection: ${SECRET}`), { name: 'error', code: '57P01' });
const errnoError = () =>
  Object.assign(new Error(`connect ECONNREFUSED ${SECRET}`), { code: 'ECONNREFUSED' });

/** The child on a stand-in process and worker; `worker` replaces the stand-in's methods. */
async function child(worker: Partial<TenantWorker> = {}, env: Record<string, string> = {}) {
  const lines: { level: string; event: string; fields: Record<string, unknown> }[] = [];
  const sent: Record<string, unknown>[] = [];
  const exits: number[] = [];
  let handler: (raw: unknown) => void = () => {};
  let options: WorkerStarterOptions | undefined;
  const at = (level: string) => (event: string, fields?: Record<string, unknown>) =>
    void lines.push({ level, event, fields: fields ?? {} });
  await runWorkerChild({
    env,
    tenantId: 'tenant-717',
    log: { info: at('info'), warn: at('warn'), error: at('error') },
    send: async (m) => void sent.push(m),
    connected: () => true,
    onMessage: (h) => {
      handler = h;
    },
    onDisconnect: () => {},
    exit: (code) => void exits.push(code),
    openDb: () => ({ db: {} as Database, close: async () => {} }),
    starter: (o) => async () => {
      options = o;
      return { stop: async () => {}, artifacts: async () => [], ...worker };
    },
  });
  const settled = async (n: number) => {
    for (let i = 0; i < 50 && sent.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  };
  return {
    lines,
    sent,
    exits,
    settled,
    message: (m: unknown) => handler(m),
    mode: (connectorId: string): StubMdnMode | undefined => options?.as2MdnMode?.(connectorId),
  };
}

describe('WP-717 the worker child (review of #395)', () => {
  it('Q-590 WP-717 AC2 the child gives the worker as2MdnMode: the starting modes, then those of an mdn message', async () => {
    const c = await child({}, { [AS2_MDN_VARIABLE]: JSON.stringify({ 'c-1': 'negative' }) });
    expect(c.sent).toEqual([{ op: 'ready' }]);
    expect([c.mode('c-1'), c.mode('c-2')]).toEqual(['negative', 'positive']);
    // A fault step while the worker runs: its next send takes the new modes.
    c.message({ op: 'mdn', id: 7, modes: { 'c-1': 'none', 'c-2': 'failed' } });
    await c.settled(2);
    expect(c.sent[1]).toEqual({ op: 'mdn-set', id: 7 });
    expect([c.mode('c-1'), c.mode('c-2')]).toEqual(['none', 'failed']);
    c.message({ op: 'mdn', id: 8, modes: {} });
    expect(c.mode('c-1')).toBe('positive');
  });

  it('WP-717 AC4 REQ-SEC-001 holdout.read_failed, housekeeping_failed and worker_stop_failed log the error code, never its message', async () => {
    const c = await child({
      artifacts: async () => Promise.reject(pgError()),
      runs: async () => Promise.reject(errnoError()),
      channelHealth: async () => Promise.reject(new Error('Failed query', { cause: pgError() })),
      housekeeping: async () => Promise.reject(errnoError()),
      stop: async () => Promise.reject(pgError()),
    });
    c.message({ op: 'artifacts', id: 1 });
    c.message({ op: 'runs', id: 2 });
    c.message({ op: 'health', id: 3, channelIds: ['ch-1'] });
    c.message({ op: 'housekeeping', id: 4 });
    await c.settled(5);
    c.message({ op: 'stop' });
    for (let i = 0; i < 50 && c.exits.length === 0; i++) await new Promise((r) => setTimeout(r, 5));

    const read = c.lines.filter((l) => l.event === 'holdout.read_failed').map((l) => l.fields);
    expect(read).toEqual([
      { tenantId: 'tenant-717', op: 'artifacts', error: 'error', code: '57P01' },
      { tenantId: 'tenant-717', op: 'runs', error: 'Error', code: 'ECONNREFUSED' },
      { tenantId: 'tenant-717', op: 'health', error: 'Error', code: '57P01' },
    ]);
    expect(c.lines.find((l) => l.event === 'holdout.housekeeping_failed')?.fields).toEqual({
      tenantId: 'tenant-717',
      error: 'Error',
      code: 'ECONNREFUSED',
    });
    expect(c.lines.find((l) => l.event === 'holdout.worker_stop_failed')).toMatchObject({
      level: 'error',
      fields: { error: 'error', code: '57P01' },
    });
    expect(c.sent.filter((m) => m.op === 'error').map((m) => m.reason)).toEqual([
      'error 57P01',
      'Error ECONNREFUSED',
      'Error 57P01',
      'Error ECONNREFUSED',
    ]);
    expect(c.exits).toEqual([0]);
    // Nothing of a message reaches a log line or the runner.
    expect(JSON.stringify([c.lines, c.sent])).not.toMatch(
      /hunter2|10\.0\.0\.9|terminating|connect /,
    );
  });
});
