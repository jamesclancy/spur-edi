import { describe, expect, it } from 'vitest';
import { loadScenarios, type Scenario } from '../src/manifest.ts';
import { archiveNameMatches, eventMatches } from '../src/observations.ts';
import { buildReport, formatReport } from '../src/report.ts';
import { type RunOptions, runScenario } from '../src/runner.ts';
import type {
  ArchiveCopy,
  ArtifactView,
  ChannelHealthView,
  RunView,
  ScenarioSetup,
  Session,
  Target,
} from '../src/target.ts';
import { tempRoot, v2, writeScenario } from './helpers.ts';

// WP-314h: the observations of CR-037 section 13 on a fake target, unit by unit (test plan).

const ARTIFACT_ID = '0b9e6a52-6f0c-4b7e-9d51-6a1c3a4b5c6d';
const REMOTE_NAME = 'ORDERS-REMOTE-4711.edi';
const EVENT_SECRET = 'mdn-message-id-SECRET-1';
const ARCHIVE_KEY_PART = 'archive-copy-SECRET.edi';
const REMOTE_PATH = '/upload/SECRET-PATH/done';

/** What the fake stack shows; each field may change during a test. */
interface Stack {
  artifacts: ArtifactView[];
  runs: RunView[];
  health: Record<string, ChannelHealthView>;
  archives: Record<string, { name: string; bytes: string }[]>;
  /** Files by channel and folder (`''` the channel's own folder). */
  remote: Record<string, Record<string, string[]>>;
}

function stack(over: Partial<Stack> = {}): Stack {
  return { artifacts: [], runs: [], health: {}, archives: {}, remote: {}, ...over };
}

/** A target whose sessions read observations from `s`; records what the runner asked for. */
function observedTarget(s: Stack, missing: (keyof Session)[] = []) {
  const asked: string[] = [];
  const setups: ScenarioSetup[] = [];
  const target: Target = {
    async open(setup) {
      setups.push(setup);
      const session: Session = {
        tenantId: 't',
        outboundChannels: [],
        async drop() {},
        async outbound() {
          return [];
        },
        async artifacts(read) {
          asked.push(`artifacts${read?.events === true ? ' with events' : ''}`);
          return s.artifacts.map((a) => (read?.events === true ? a : { ...a, events: undefined }));
        },
        async runs() {
          return s.runs;
        },
        async channelHealth(channel) {
          return s.health[channel] ?? { consecutiveFailures: 0, lastSuccess: false };
        },
        async archives(channel): Promise<ArchiveCopy[]> {
          return (s.archives[channel] ?? []).map((c) => ({
            name: c.name,
            read: async () => Buffer.from(c.bytes),
          }));
        },
        async remote(channel, folder) {
          asked.push(`remote ${channel} ${folder ?? '(own)'}`);
          return s.remote[channel]?.[folder ?? ''] ?? [];
        },
        async close() {},
      };
      for (const key of missing) delete (session as unknown as Record<string, unknown>)[key];
      return session;
    },
    async close() {},
  };
  return { target, asked, setups };
}

function fakeTime() {
  let t = 1_000_000;
  return {
    pollMs: 100,
    clock: { now: () => new Date(t) },
    sleep: async (ms: number) => {
      t += Math.max(0, ms);
      await new Promise((resolve) => setImmediate(resolve));
    },
  } satisfies RunOptions;
}

async function scenario(over: Record<string, unknown>, files: Record<string, string> = {}) {
  const root = await tempRoot();
  await writeScenario(root, 'observe', v2({ expect: {}, timeBudgetSeconds: 2, ...over }), files);
  const [loaded] = await loadScenarios(root);
  return loaded as Scenario;
}

const outFile = (over: Partial<ArtifactView> = {}): ArtifactView => ({
  kind: 'file',
  direction: 'out',
  status: 'ok',
  stage: 'sent',
  ackState: 'none',
  channel: 'out',
  ...over,
});

const sent = (remoteName: string) => ({
  level: 'info',
  code: 'SENT',
  data: { remoteName, channelId: 'c-1', alreadyPresent: 'false' },
});

/** Every line the report shows, text and JSON, for the AC6 checks. */
function printed(results: Awaited<ReturnType<typeof runScenario>>[]): string {
  const report = buildReport(results, 'local');
  return formatReport(report) + JSON.stringify(report);
}

describe('expect.events (WP-314h)', () => {
  it('REQ-ACK-005 AC1 one SENT event on the sent file, one whose data.remoteName matches a glob, and one AS2_MDN info event', async () => {
    const s = stack({
      artifacts: [
        outFile({ events: [sent(REMOTE_NAME)] }),
        outFile({
          channel: 'as2-out',
          events: [{ level: 'info', code: 'AS2_MDN', data: { messageId: EVENT_SECRET } }],
        }),
      ],
    });
    const { target, asked } = observedTarget(s);
    const result = await runScenario(
      target,
      await scenario({
        expect: {
          events: [
            { match: { kind: 'file', direction: 'out', channel: 'out' }, code: 'SENT', count: 1 },
            {
              match: { channel: 'out' },
              code: 'SENT',
              level: 'info',
              data: { remoteName: 'ORDERS-*.edi' },
              count: 1,
            },
            { match: { channel: 'as2-out' }, code: 'AS2_MDN', level: 'info', count: 1 },
          ],
        },
      }),
      fakeTime(),
    );
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    // Events are read only because an expectation needs them.
    expect(asked).toContain('artifacts with events');
  });

  it('REQ-ACK-005 AC1 AC6 a level, code, count or data glob that does not hold fails, naming code and level, never a data value', async () => {
    const s = stack({ artifacts: [outFile({ events: [sent(REMOTE_NAME)] })] });
    const { target } = observedTarget(s);
    const result = await runScenario(
      target,
      await scenario({
        expect: {
          events: [
            { match: { channel: 'out' }, code: 'SENT', data: { remoteName: 'INVOIC-*' } },
            { match: { channel: 'out' }, code: 'SENT', level: 'warn' },
            { match: { channel: 'out' }, code: 'SENT', count: 2 },
            { match: { channel: 'out' }, code: 'AS2_MDN' },
          ],
        },
      }),
      fakeTime(),
    );
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'event code=SENT data=(given) on artifact channel=out: expected at least 1 match, got 0 within 2 s',
      'event code=SENT level=warn on artifact channel=out: expected at least 1 match, got 0 within 2 s',
      'event code=SENT on artifact channel=out: expected 2 matches, got 1 within 2 s',
      'event code=AS2_MDN on artifact channel=out: expected at least 1 match, got 0 within 2 s',
    ]);
    const text = printed([result]);
    expect(text).not.toContain(REMOTE_NAME);
    expect(text).not.toContain('INVOIC');
  });

  it('REQ-ACK-005 AC1 an event matches on level, code and every data glob, data values as strings', () => {
    const event = sent(REMOTE_NAME);
    const entry = { match: {}, code: 'SENT', level: 'info' as const };
    expect(eventMatches(event, entry)).toBe(true);
    expect(eventMatches(event, { ...entry, data: { remoteName: '*4711*' } })).toBe(true);
    expect(eventMatches(event, { ...entry, data: { alreadyPresent: 'false' } })).toBe(true);
    expect(eventMatches(event, { ...entry, data: { missing: '*' } })).toBe(false);
    expect(eventMatches(event, { ...entry, level: 'error' })).toBe(false);
    expect(eventMatches(event, { match: {}, code: 'NOT_SENT' })).toBe(false);
  });
});

describe('expect.archives (WP-314h)', () => {
  const received = (name: string) => [{ name, bytes: 'UNA-archived' }];

  it('REQ-CH-012 AC2 the archive copy of the received file passes, and fails with count 2', async () => {
    const s = stack({ archives: { 'demo-in': received('orders.edi') } });
    const pass = await runScenario(
      observedTarget(s).target,
      await scenario(
        {
          expect: {
            archives: [
              {
                channel: 'demo-in',
                name: 'orders.edi',
                count: 1,
                file: 'expected/archived.edi',
                compare: 'byte',
              },
            ],
          },
        },
        { 'expected/archived.edi': 'UNA-archived' },
      ),
      fakeTime(),
    );
    expect(pass).toMatchObject({ passed: true, symptoms: [] });

    const fail = await runScenario(
      observedTarget(s).target,
      await scenario({ expect: { archives: [{ channel: 'demo-in', name: '*.edi', count: 2 }] } }),
      fakeTime(),
    );
    expect(fail.symptoms).toEqual([
      'archive entry 1 on channel demo-in: expected 2 matches, got 1 within 2 s',
    ]);
  });

  it('REQ-CH-012 AC2 AC6 both archive key forms match the name glob; a copy that differs from the expected file fails without its key', async () => {
    expect(archiveNameMatches('orders.edi', 'orders.edi')).toBe(true);
    expect(archiveNameMatches(`orders.edi.${ARTIFACT_ID}`, 'orders.edi')).toBe(true);
    expect(archiveNameMatches(`orders.edi.${ARTIFACT_ID}`, '*.edi')).toBe(true);
    expect(archiveNameMatches('orders.edi.not-an-id', 'orders.edi')).toBe(false);
    expect(archiveNameMatches('invoice.edi', 'orders.*')).toBe(false);

    const s = stack({
      archives: {
        'demo-in': [
          { name: ARCHIVE_KEY_PART, bytes: 'first bytes' },
          { name: `${ARCHIVE_KEY_PART}.${ARTIFACT_ID}`, bytes: 'other bytes' },
        ],
      },
    });
    const result = await runScenario(
      observedTarget(s).target,
      await scenario(
        {
          expect: {
            archives: [
              { channel: 'demo-in', name: ARCHIVE_KEY_PART, count: 2 },
              {
                channel: 'demo-in',
                name: ARCHIVE_KEY_PART,
                file: 'expected/archived.edi',
                compare: 'byte',
              },
            ],
          },
        },
        { 'expected/archived.edi': 'first bytes' },
      ),
      fakeTime(),
    );
    expect(result.passed).toBe(false);
    expect(result.symptoms).toHaveLength(1);
    expect(result.symptoms[0]).toMatch(/^archive entry 2 on channel demo-in /);
    expect(printed([result])).not.toContain(ARCHIVE_KEY_PART.slice(0, 20));
  });
});

describe('expect.remote (WP-314h)', () => {
  it('REQ-CH-002 AC3 absent after delete, present in a moved-to folder, present in the inbound folder after leave', async () => {
    const s = stack({
      remote: {
        'del-in': { '': [] },
        'move-in': { '': [], 'done/{scenario}': [REMOTE_NAME] },
        'leave-in': { '': [REMOTE_NAME] },
      },
    });
    const { target, asked, setups } = observedTarget(s);
    const result = await runScenario(
      target,
      await scenario({
        expect: {
          remote: [
            { channel: 'del-in', name: '*.edi', state: 'absent' },
            { channel: 'move-in', name: '*.edi', state: 'absent' },
            { channel: 'move-in', name: 'ORDERS-*', state: 'present', folder: 'done/{scenario}' },
            { channel: 'leave-in', name: REMOTE_NAME, state: 'present' },
          ],
        },
      }),
      fakeTime(),
    );
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    expect(asked).toContain('remote move-in done/{scenario}');
    // The channels whose files are read are named, so the target reaches their twins.
    expect(setups[0]?.channels).toEqual(expect.arrayContaining(['del-in', 'move-in', 'leave-in']));
    expect(setups[0]?.observeOnly).toEqual([]);
  });

  it('REQ-CH-002 AC3 AC6 a file in the wrong state fails naming the entry and channel, never the name or folder', async () => {
    const s = stack({ remote: { 'del-in': { '': [REMOTE_NAME] }, 'move-in': { '': [] } } });
    const result = await runScenario(
      observedTarget(s).target,
      await scenario({
        expect: {
          remote: [
            { channel: 'del-in', name: REMOTE_NAME, state: 'absent' },
            {
              channel: 'move-in',
              name: REMOTE_NAME,
              state: 'present',
              folder: `${REMOTE_PATH}/{scenario}`,
            },
          ],
        },
      }),
      fakeTime(),
    );
    expect(result.symptoms).toEqual([
      "remote entry 1 on channel del-in: expected absent in the channel's folder, got present within 2 s",
      'remote entry 2 on channel move-in: expected present in the given folder, got absent within 2 s',
    ]);
    const text = printed([result]);
    expect(text).not.toContain(REMOTE_NAME);
    expect(text).not.toContain('SECRET-PATH');
  });

  for (const folder of ['../../../etc', '/etc', '..', 'done', 'a/../{scenario}', 'x\\{scenario}']) {
    it(`REQ-CH-002 a remote folder outside the scenario's own folders is an invalid scenario: ${folder}`, async () => {
      for (const where of ['expect', 'wait'] as const) {
        const root = await tempRoot();
        const entry = { channel: 'in', name: '*', state: 'present', folder };
        await writeScenario(
          root,
          'bad-folder',
          v2(
            where === 'expect'
              ? { expect: { remote: [entry] } }
              : {
                  steps: [
                    { do: 'drop', channel: 'in', file: 'inbound/orders.edi' },
                    { do: 'wait', until: { remote: [entry] } },
                  ],
                },
          ),
        );
        await expect(loadScenarios(root)).rejects.toThrow(
          /folder: a remote folder needs a \{scenario\} segment/,
        );
      }
    });
  }

  it('REQ-CH-002 a remote folder with a {scenario} segment, absolute or relative, is valid', async () => {
    for (const folder of ['/upload/{scenario}/done', 'done-{scenario}', 'out/{scenario}/']) {
      const root = await tempRoot();
      await writeScenario(
        root,
        'good-folder',
        v2({ expect: { remote: [{ channel: 'in', name: '*', state: 'present', folder }] } }),
      );
      await expect(loadScenarios(root)).resolves.toHaveLength(1);
    }
  });

  it('REQ-CH-002 a remote folder with a token other than {scenario} is an invalid scenario', async () => {
    const root = await tempRoot();
    await writeScenario(
      root,
      'bad-folder',
      v2({
        expect: {
          remote: [
            { channel: 'in', name: '*', state: 'present', folder: '/x/{scenario}/{twin.host}' },
          ],
        },
      }),
    );
    await expect(loadScenarios(root)).rejects.toThrow(/expect\.remote\.0\.folder: unknown token/);
  });
});

describe('expect.runs and expect.channels (WP-314h)', () => {
  it('REQ-CH-005 REQ-CH-011 AC4 failures at least 1 with CHANNEL_AUTH, and the run of the route ends error', async () => {
    const s = stack({
      health: {
        'sftp-in': { consecutiveFailures: 2, lastSuccess: false, lastErrorCode: 'CHANNEL_AUTH' },
      },
      runs: [
        { trigger: 'manual', status: 'error', route: 'DEMO' },
        { trigger: 'event', status: 'ok' },
      ],
    });
    const { target, setups } = observedTarget(s);
    const result = await runScenario(
      target,
      await scenario({
        secrets: { 'sftp-in': { password: 'wrong' } },
        steps: [
          { do: 'wait', until: { channels: [{ channel: 'sftp-in', failures: { min: 1 } }] } },
        ],
        expect: {
          channels: [
            {
              channel: 'sftp-in',
              failures: { min: 1 },
              lastSuccess: 'unset',
              errorCode: 'CHANNEL_AUTH',
            },
          ],
          runs: [
            { match: { trigger: 'manual', route: 'DEMO' }, status: 'error', count: 1 },
            { match: {}, count: 2 },
          ],
        },
      }),
      fakeTime(),
    );
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    // SPEC-Q-546: the runner never logs in to a channel the manifest only observes.
    expect(setups[0]?.observeOnly).toEqual(['sftp-in']);
  });

  it('REQ-CH-011 AC4 AC6 health and runs that do not hold fail with counts, states and codes only', async () => {
    const s = stack({
      health: { 'sftp-in': { consecutiveFailures: 0, lastSuccess: true } },
      runs: [{ trigger: 'manual', status: 'running', route: 'DEMO' }],
    });
    const result = await runScenario(
      observedTarget(s).target,
      await scenario({
        expect: {
          channels: [
            {
              channel: 'sftp-in',
              failures: { min: 1 },
              lastSuccess: 'unset',
              errorCode: 'CHANNEL_AUTH',
            },
            { channel: 'sftp-in', failures: 3 },
          ],
          runs: [
            { match: { trigger: 'manual', route: 'DEMO' }, status: 'error' },
            { match: { trigger: 'schedule' } },
          ],
        },
      }),
      fakeTime(),
    );
    expect(result.symptoms).toEqual([
      'run trigger=manual route=DEMO status expected error, got running within 2 s',
      'run trigger=schedule: expected at least 1 match, got 0 within 2 s',
      'channel sftp-in failures expected at least 1, got 0 within 2 s',
      'channel sftp-in lastSuccess expected unset, got set within 2 s',
      'channel sftp-in errorCode expected CHANNEL_AUTH, got none within 2 s',
      'channel sftp-in failures expected 3, got 0 within 2 s',
    ]);
  });

  it('WP-314h an observation a target cannot read fails the scenario, never passes', async () => {
    const { target } = observedTarget(stack(), ['runs', 'channelHealth', 'archives', 'remote']);
    const result = await runScenario(
      target,
      await scenario({
        expect: {
          runs: [{ match: {}, count: 0 }],
          channels: [{ channel: 'in', failures: 0 }],
          archives: [{ channel: 'in', name: '*', count: 0 }],
          remote: [{ channel: 'in', name: '*', state: 'absent' }],
        },
      }),
      fakeTime(),
    );
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'expect.archives cannot be read on this target within 2 s',
      'expect.remote cannot be read on this target within 2 s',
      'expect.runs cannot be read on this target within 2 s',
      'expect.channels cannot be read on this target within 2 s',
    ]);
  });
});

describe('ackState none (WP-314h)', () => {
  it('REQ-ACK-004 AC5 a file sent to a partner that does not acknowledge has ackState none, and an expect.acks entry with none passes', async () => {
    const s = stack({ artifacts: [outFile({ ackState: 'none' })] });
    const result = await runScenario(
      observedTarget(s).target,
      await scenario({
        expect: {
          acks: [{ match: { kind: 'file', direction: 'out' }, ackState: 'none', count: 1 }],
        },
      }),
      fakeTime(),
    );
    expect(result).toMatchObject({ passed: true, symptoms: [] });

    const expecting = stack({ artifacts: [outFile({ ackState: 'expected' })] });
    const fail = await runScenario(
      observedTarget(expecting).target,
      await scenario({
        expect: { acks: [{ match: { kind: 'file', direction: 'out' }, ackState: 'none' }] },
      }),
      fakeTime(),
    );
    expect(fail.symptoms).toEqual([
      'acknowledgement of artifact kind=file direction=out expected none, got expected within 2 s',
    ]);
  });
});

describe('wait.until with observations (WP-314h, CR-037 section 3)', () => {
  it('WP-314h each observation key can be waited for, and a wait that holds lets the next step run', async () => {
    const s = stack({
      artifacts: [outFile({ events: [sent(REMOTE_NAME)] })],
      runs: [{ trigger: 'manual', status: 'ok', route: 'DEMO' }],
      health: { in: { consecutiveFailures: 0, lastSuccess: true } },
      archives: { in: [{ name: 'orders.edi', bytes: 'x' }] },
      remote: { in: { '': [] } },
    });
    const { target, asked } = observedTarget(s);
    const result = await runScenario(
      target,
      await scenario({
        steps: [
          { do: 'drop', channel: 'in', file: 'inbound/orders.edi' },
          { do: 'wait', until: { events: [{ match: {}, code: 'SENT' }] } },
          { do: 'wait', until: { runs: [{ match: { route: 'DEMO' }, status: 'ok' }] } },
          { do: 'wait', until: { channels: [{ channel: 'in', lastSuccess: 'set' }] } },
          { do: 'wait', until: { archives: [{ channel: 'in', name: 'orders.edi' }] } },
          { do: 'wait', until: { remote: [{ channel: 'in', name: '*', state: 'absent' }] } },
        ],
      }),
      fakeTime(),
    );
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    expect(asked).toContain('artifacts with events');
    expect(asked).toContain('remote in (own)');
  });

  it('WP-314h a wait on an observation that never holds fails with the CR-037 symptom', async () => {
    const { target } = observedTarget(stack());
    const result = await runScenario(
      target,
      await scenario({
        steps: [{ do: 'wait', until: { runs: [{ match: { trigger: 'schedule' } }] } }],
      }),
      fakeTime(),
    );
    expect(result).toMatchObject({ passed: false, step: 1 });
    expect(result.symptoms[0]).toBe('step 1: wait did not hold within 2 s');
  });
});
