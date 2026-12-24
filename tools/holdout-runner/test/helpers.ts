import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { onTestFinished } from 'vitest';
import type { ArtifactView, OutboundFile, ScenarioSetup, Session, Target } from '../src/target.ts';

/** A scenario root outside the repository (the OS temp folder), removed after the test. */
export async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'spur-holdout-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** Payload values of the synthetic files; a report must never contain them (AC2). */
export const SECRET_PAYLOAD = 'PAYLOAD-PO-4711';
export const EXPECTED_VALUE = 'EXPECTED-TOTAL-99.95';

export const INBOUND = `UNB+UNOC:3+SENDER:14+RECEIVER:14+261221:0930+REF1'UNH+1+ORDERS:D:96A:UN'BGM+220+${SECRET_PAYLOAD}+9'UNT+3+1'UNZ+1+REF1'`;
export const OUTPUT = `{"order":"${SECRET_PAYLOAD}","total":"${EXPECTED_VALUE}"}`;

export function manifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 1,
    set: 'A',
    tags: ['critical'],
    description: 'Synthetic orders to JSON.',
    bundle: 'bundle.zip',
    inbound: [{ channel: 'in', file: 'inbound/orders.edi' }],
    expect: {
      outbound: [
        { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'semantic' },
      ],
      artifacts: [
        { match: { kind: 'file', direction: 'in', filename: 'orders.edi' }, status: 'ok' },
      ],
    },
    timeBudgetSeconds: 2,
    ...over,
  };
}

/** A format 2 manifest's overrides: steps instead of inbound (CR-037 section 3). */
export const v2 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  format: 2,
  inbound: undefined,
  steps: [{ do: 'drop', channel: 'in', file: 'inbound/orders.edi' }],
  ...over,
});

/** Writes `sets/<set>/<name>/` with a manifest and the files it names. */
export async function writeScenario(
  root: string,
  name: string,
  over: Record<string, unknown> = {},
  files: Record<string, string> = {},
): Promise<string> {
  const m = manifest(over);
  const folder = join(root, 'sets', String(m.set), name);
  const all = {
    'bundle.zip': 'synthetic bundle',
    'inbound/orders.edi': INBOUND,
    'expected/order.json': OUTPUT,
    ...files,
    'scenario.json': JSON.stringify(m),
  };
  for (const [rel, body] of Object.entries(all)) {
    await mkdir(dirname(join(folder, rel)), { recursive: true });
    await writeFile(join(folder, rel), body);
  }
  return folder;
}

/** What the fake stack does with a dropped file. */
export type Behaviour = (
  drop: { channel: string; name: string; bytes: Uint8Array },
  stack: FakeStack,
) => void;

export interface FakeStack {
  outbound: Map<string, OutboundFile[]>;
  artifacts: ArtifactView[];
}

export interface FakeTarget extends Target {
  events: string[];
  setups: ScenarioSetup[];
}

/** Writes the expected output on `out` and records an ok inbound file artifact. */
export const happy: Behaviour = (drop, stack) => {
  stack.artifacts.push({
    kind: 'file',
    direction: 'in',
    status: 'ok',
    stage: 'received',
    ackState: 'none',
    filename: drop.name,
    channel: drop.channel,
  });
  stack.outbound.get('out')?.push({ name: 'order-1.json', bytes: Buffer.from(OUTPUT) });
};

/** A target whose stack is a function of the drops; it records what the runner did, in order. */
export function fakeTarget(behaviour: Behaviour = happy, outboundChannels = ['out']): FakeTarget {
  const events: string[] = [];
  const setups: ScenarioSetup[] = [];
  let tenants = 0;
  return {
    events,
    setups,
    async open(setup): Promise<Session> {
      setups.push(setup);
      const tenantId = `tenant-${++tenants}`;
      events.push(`open ${setup.name} ${tenantId}`, `apply ${tenantId}`);
      const stack: FakeStack = {
        outbound: new Map(outboundChannels.map((c) => [c, []])),
        artifacts: [],
      };
      return {
        tenantId,
        outboundChannels,
        async drop(channel, name, bytes) {
          events.push(`drop ${tenantId} ${channel} ${name}`);
          behaviour({ channel, name, bytes }, stack);
        },
        async outbound(channel) {
          return stack.outbound.get(channel) ?? [];
        },
        async artifacts() {
          return stack.artifacts;
        },
        async close() {
          events.push(`close ${tenantId}`);
        },
      };
    },
    async close() {
      events.push('target closed');
    },
  };
}
