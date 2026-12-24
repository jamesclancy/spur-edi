import { describe, expect, it } from 'vitest';
import { loadScenarios, type Scenario } from '../src/manifest.ts';
import { buildReport, formatReport } from '../src/report.ts';
import { type RunOptions, runScenario } from '../src/runner.ts';
import { fieldValue, resolver, substitute } from '../src/steps.ts';
import type { ArtifactView, OutboundFile, Session, Target } from '../src/target.ts';
import { OUTPUT, tempRoot, v2, writeScenario } from './helpers.ts';

/** A fake clock whose sleeps move time on at once, so budgets of seconds take no real time. */
function fakeTime() {
  let t = 1_000_000;
  return {
    now: () => t,
    options: {
      pollMs: 100,
      clock: { now: () => new Date(t) },
      sleep: async (ms: number) => {
        t += Math.max(0, ms);
        await new Promise((resolve) => setImmediate(resolve));
      },
    } satisfies RunOptions,
  };
}

interface Timed<T> {
  at: number;
  until?: number;
  item: T;
}

/** What the fake stack does with a drop: items to show at a time from now (ms). */
type React = (drop: { channel: string; name: string; bytes: Uint8Array }) => {
  outbound?: { channel: string; file: OutboundFile; after: number }[];
  /** `until`, if given, is when the artifact stops showing (ms from now), as when its state moves on. */
  artifacts?: { artifact: ArtifactView; after: number; until?: number }[];
};

/** A target whose stack shows outbound files and artifacts at times of the fake clock. */
function timedTarget(now: () => number, react: React = () => ({})) {
  const drops: { at: number; channel: string; name: string; bytes: Uint8Array }[] = [];
  let opened = 0;
  const outbound: Timed<{ channel: string; file: OutboundFile }>[] = [];
  const artifacts: Timed<ArtifactView>[] = [];
  const target: Target & { drops: typeof drops; opened: () => number } = {
    drops,
    opened: () => opened,
    async open(): Promise<Session> {
      opened++;
      return {
        tenantId: 't',
        outboundChannels: ['out'],
        async drop(channel, name, bytes) {
          drops.push({ at: now(), channel, name, bytes });
          const r = react({ channel, name, bytes });
          for (const o of r.outbound ?? [])
            outbound.push({ at: now() + o.after, item: { channel: o.channel, file: o.file } });
          for (const a of r.artifacts ?? [])
            artifacts.push({
              at: now() + a.after,
              ...(a.until === undefined ? {} : { until: now() + a.until }),
              item: a.artifact,
            });
        },
        async outbound(channel) {
          return outbound
            .filter((o) => o.at <= now() && o.item.channel === channel)
            .map((o) => o.item.file);
        },
        async artifacts() {
          return artifacts
            .filter((a) => a.at <= now() && (a.until === undefined || now() < a.until))
            .map((a) => a.item);
        },
        async close() {},
      };
    },
    async close() {},
  };
  return target;
}

async function scenario(over: Record<string, unknown>, files: Record<string, string> = {}) {
  const root = await tempRoot();
  await writeScenario(root, 'steps', v2({ expect: {}, timeBudgetSeconds: 30, ...over }), files);
  const [loaded] = await loadScenarios(root);
  return loaded as Scenario;
}

const out = (name: string, body: string, after: number) => ({
  channel: 'out',
  file: { name, bytes: Buffer.from(body) },
  after,
});
const artifact = (over: Partial<ArtifactView>): ArtifactView => ({
  kind: 'file',
  direction: 'out',
  status: 'ok',
  stage: 'sent',
  ackState: 'none',
  ...over,
});

const ICN = '000004711';
const X12 =
  `ISA*00*          *00*          *ZZ*SPUR           *ZZ*BIGBOX         *261224*1200*U*00401*${ICN}*0*P*>~` +
  'GS*PO*SPUR*BIGBOX*20261224*1200*1*X*004010~ST*850*0001~BEG*00*SA*PO-SECRET-1**20261224~SE*3*0001~GE*1*1~IEA*1*' +
  `${ICN}~`;
const TEMPLATE_997 =
  'ISA*00*          *00*          *ZZ*BIGBOX         *ZZ*SPUR           *261224*1201*U*00401*000000001*0*P*>~' +
  'GS*FA*BIGBOX*SPUR*20261224*1201*1*X*004010~ST*997*0001~AK1*PO*1~AK9*A*1*1*1~SE*4*0001~GE*1*1~IEA*1*000000001~' +
  '\nTA1*{{capture:our-icn}}*261224*1200*A*000~';

const dropA = { do: 'drop', channel: 'in', file: 'inbound/orders.edi', name: 'a.edi' };
const dropB = { do: 'drop', channel: 'in', file: 'inbound/orders.edi', name: 'b.edi' };
const waitOut = (extra: Record<string, unknown> = {}) => ({
  do: 'wait',
  until: {
    outbound: [
      { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'semantic' },
    ],
  },
  ...extra,
});

describe('step engine (CR-037 sections 3 and 7, WP-314f)', () => {
  it('WP-314f AC3 a drop after a wait on expect.outbound runs only once the first output is on the twin', async () => {
    const time = fakeTime();
    const target = timedTarget(time.now, (d) =>
      d.name === 'a.edi' ? { outbound: [out('a.json', OUTPUT, 3_000)] } : {},
    );
    const s = await scenario({
      steps: [dropA, waitOut(), dropB],
      expect: { extraOutbound: [{ channel: 'out', name: '*' }] },
    });
    const result = await runScenario(target, s, time.options);
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    const [a, b] = target.drops;
    expect(b?.at ?? 0).toBeGreaterThanOrEqual((a?.at ?? 0) + 3_000);
  });

  it('WP-314f AC3 a wait that does not hold fails the step, stops later steps, and still reads expectations', async () => {
    const time = fakeTime();
    const target = timedTarget(time.now);
    const s = await scenario({
      steps: [dropA, waitOut({ timeoutSeconds: 2 }), dropB],
      expect: { artifacts: [{ match: { kind: 'file', direction: 'in' } }] },
    });
    const result = await runScenario(target, s, time.options);
    expect(result).toMatchObject({
      passed: false,
      step: 2,
      symptoms: [
        'step 2: wait did not hold within 2 s',
        'artifact kind=file direction=in: expected at least 1 match, got 0',
      ],
    });
    expect(target.drops.map((d) => d.name)).toEqual(['a.edi']);
    // Without timeoutSeconds, the wait takes the rest of the budget from the first step.
    const rest = await runScenario(
      timedTarget(time.now),
      await scenario({ steps: [{ ...dropA, delaySeconds: 1 }, waitOut()], timeBudgetSeconds: 5 }),
      time.options,
    );
    expect(rest.symptoms[0]).toBe('step 2: wait did not hold within 4 s');
  });

  it('WP-314f AC3 a wait whose timeoutSeconds runs past the time budget fails once the budget has passed', async () => {
    const time = fakeTime();
    // The output appears at 50 s, after the 30 s budget but within the wait's 100 s.
    const target = timedTarget(time.now, (d) =>
      d.name === 'a.edi' ? { outbound: [out('a.json', OUTPUT, 50_000)] } : {},
    );
    const result = await runScenario(
      target,
      await scenario({
        steps: [dropA, waitOut({ timeoutSeconds: 100 }), dropB],
        timeBudgetSeconds: 30,
      }),
      time.options,
    );
    expect(result).toMatchObject({
      passed: false,
      step: 2,
      symptoms: ['step 2: wait did not hold within 30 s'],
    });
    expect(target.drops.map((d) => d.name)).toEqual(['a.edi']);
    expect(time.now() - 1_000_000).toBeLessThan(50_000);
  });

  it('WP-314f AC3 a step whose delay passes the budget fails without running', async () => {
    const time = fakeTime();
    const target = timedTarget(time.now);
    const result = await runScenario(
      target,
      await scenario({ steps: [{ ...dropA, delaySeconds: 60 }], timeBudgetSeconds: 5 }),
      time.options,
    );
    expect(result.symptoms).toEqual([
      'step 1 (drop): the time budget passed before the step started',
    ]);
    expect(target.drops).toEqual([]);
  });

  it('WP-314f AC3 steps that hold run to the polling loop, which keeps the time budget', async () => {
    const time = fakeTime();
    const result = await runScenario(
      timedTarget(time.now),
      await scenario({
        steps: [dropA],
        expect: { artifacts: [{ match: { kind: 'file' } }] },
        timeBudgetSeconds: 3,
      }),
      time.options,
    );
    expect(result.symptoms).toEqual([
      'artifact kind=file: expected at least 1 match, got 0 within 3 s',
    ]);
  });

  it('WP-314f AC4 an ISA:13 capture substituted into a 997 template makes the dropped file carry exactly that value', async () => {
    const time = fakeTime();
    const target = timedTarget(time.now, (d) =>
      d.name === 'po.edi' ? { outbound: [out('850-1.x12', X12, 1_000)] } : {},
    );
    const s = await scenario(
      {
        steps: [
          { do: 'drop', channel: 'in', file: 'inbound/orders.edi', name: 'po.edi' },
          {
            do: 'wait',
            until: {
              outbound: [
                { channel: 'out', name: '*.x12', file: 'expected/850.x12', compare: 'semantic' },
              ],
            },
          },
          {
            do: 'capture',
            name: 'our-icn',
            from: { outbound: { channel: 'out', name: '*.x12' }, field: 'ISA:13' },
          },
          {
            do: 'drop',
            channel: 'in',
            file: 'templates/997.x12',
            name: '997.x12',
            substitute: true,
          },
        ],
        expect: { extraOutbound: [{ channel: 'out', name: '*' }] },
      },
      { 'expected/850.x12': X12, 'templates/997.x12': TEMPLATE_997 },
    );
    const result = await runScenario(target, s, time.options);
    expect(result).toMatchObject({ passed: true });
    const dropped = Buffer.from(target.drops[1]?.bytes ?? []).toString('utf8');
    expect(dropped).toBe(TEMPLATE_997.replace('{{capture:our-icn}}', ICN));
    expect(fieldValue(Buffer.from(dropped), 'TA1:1')).toBe(ICN);
  });

  it('WP-314f AC4 a capture with no or two matching files fails the step', async () => {
    const capture = {
      do: 'capture',
      name: 'icn',
      from: { outbound: { channel: 'out', name: '*.x12' }, field: 'ISA:13' },
    };
    for (const [files, got] of [
      [[], 0],
      [[out('1.x12', X12, 0), out('2.x12', X12, 0)], 2],
    ] as const) {
      const time = fakeTime();
      const target = timedTarget(time.now, () => ({ outbound: [...files] }));
      const result = await runScenario(
        target,
        await scenario({ steps: [dropA, capture, dropB] }),
        time.options,
      );
      expect(result.step).toBe(2);
      expect(result.symptoms[0]).toBe(
        `step 2 (capture): ${got} outbound files on channel out match, expected 1`,
      );
      expect(target.drops).toHaveLength(1);
    }
    // A file with no value at the address fails it too.
    const time = fakeTime();
    const result = await runScenario(
      timedTarget(time.now, () => ({ outbound: [out('1.x12', OUTPUT, 0)] })),
      await scenario({ steps: [dropA, capture] }),
      time.options,
    );
    expect(result.symptoms[0]).toBe(
      'step 2 (capture): the outbound file has no value at the field address',
    );
  });

  it('WP-314f AC4 an artifact capture feeds a match; the report shows neither the value nor the template', async () => {
    const time = fakeTime();
    const target = timedTarget(time.now, (d) =>
      d.name === 'a.edi'
        ? {
            artifacts: [
              { artifact: artifact({ controlRef: ICN, filename: 'po-out.x12' }), after: 0 },
              {
                artifact: artifact({ direction: 'in', controlRef: ICN, ackState: 'expected' }),
                after: 0,
              },
            ],
          }
        : {},
    );
    const s = await scenario(
      {
        steps: [
          dropA,
          {
            do: 'capture',
            name: 'our-icn',
            from: { artifact: { direction: 'out' }, field: 'controlRef' },
          },
          {
            do: 'drop',
            channel: 'in',
            file: 'templates/997.x12',
            name: '997.x12',
            substitute: true,
          },
          {
            do: 'wait',
            until: {
              acks: [
                {
                  match: { controlRef: '{{capture:our-icn}}', direction: 'out' },
                  ackState: 'accepted',
                },
              ],
            },
            timeoutSeconds: 1,
          },
        ],
        expect: { artifacts: [{ match: { controlRef: '{{capture:our-icn}}' }, count: 2 }] },
      },
      { 'templates/997.x12': TEMPLATE_997 },
    );
    const result = await runScenario(target, s, time.options);
    expect(result.symptoms).toEqual(['step 4: wait did not hold within 1 s']);
    const report = buildReport([result], 'local');
    expect(report.sets[0]?.failures[0]?.step).toBe(4);
    const text = `${JSON.stringify(report)}${formatReport(report)}`;
    expect(text).not.toContain(ICN);
    expect(text).not.toContain('TA1');
    expect(text).not.toContain('BIGBOX');
    // A match field given by a capture is shown as (captured).
    const unmet = await runScenario(
      timedTarget(time.now),
      await scenario({
        steps: [dropA, { do: 'capture', name: 'nope', from: { artifact: {}, field: 'filename' } }],
        expect: { artifacts: [{ match: { controlRef: '{{capture:nope}}' } }] },
      }),
      time.options,
    );
    expect(unmet.symptoms).toEqual([
      'step 2 (capture): 0 artifacts match (any), expected 1',
      'artifact controlRef=(captured): expected at least 1 match, got 0',
    ]);
  });

  it('WP-314f AC4 substitution needs UTF-8 and a capture that ran; field addresses read EDI and JSON', () => {
    const captures = new Map([['a', 'X']]);
    expect(substitute(Buffer.from([0xff, 0xfe]), captures)).toEqual({
      symptom: 'the file is not valid UTF-8 and cannot be substituted',
    });
    expect(substitute(Buffer.from('{{capture:b}}'), captures)).toEqual({
      symptom: 'capture b has not run',
    });
    expect(resolver(captures)({ filename: '{{capture:b}}', kind: 'file' }).filename).not.toBe(
      '{{capture:b}}',
    );
    const json = Buffer.from(
      '{"header":{"orderNumber":"PO-1","total":12.50},"lines":[{"item":"A"},{"item":"B"}]}',
    );
    expect(fieldValue(json, 'header:orderNumber')).toBe('PO-1');
    expect(fieldValue(json, 'header:total')).toBe('12.50');
    expect(fieldValue(json, 'lines[2]:item')).toBe('B');
    expect(fieldValue(json, 'lines:item')).toBeUndefined();
    expect(fieldValue(json, 'header[2]:orderNumber')).toBeUndefined();
    expect(fieldValue(json, 'header:missing')).toBeUndefined();
    expect(fieldValue(json, 'header')).toBeUndefined();
    expect(fieldValue(Buffer.from('not json'), 'a:b')).toBeUndefined();
    const edi = Buffer.from(X12);
    expect(fieldValue(edi, 'ISA:13')).toBe(ICN);
    expect(fieldValue(edi, 'GS:2')).toBe('SPUR');
    expect(fieldValue(edi, 'ISA')).toBeUndefined();
    expect(fieldValue(edi, 'ISA:13.2')).toBeUndefined();
    const edifact = Buffer.from(
      "UNB+UNOC:3+S:14+R:14+261224:1200+REF9'UNH+1+ORDERS:D:96A:UN'UNT+2+1'UNZ+1+REF9'",
    );
    expect(fieldValue(edifact, 'UNB:5')).toBe('REF9');
    expect(fieldValue(edifact, 'UNB:2.2')).toBe('14');
    expect(fieldValue(edifact, 'UNH:2')).toBeUndefined();
  });

  it('WP-314f AC5 settleSeconds: an outbound file appearing during the settle period fails expect.outbound with no entries', async () => {
    const late = (after: number) => (d: { name: string }) =>
      d.name === 'a.edi' ? { outbound: [out('late.json', OUTPUT, after)] } : {};
    const run = async (settleSeconds: number, after: number) => {
      const time = fakeTime();
      return runScenario(
        timedTarget(time.now, late(after)),
        await scenario({ steps: [dropA], settleSeconds, expect: { outbound: [] } }),
        time.options,
      );
    };
    expect((await run(2, 1_000)).symptoms).toEqual([
      '1 unexpected outbound file on channel out after settling 2 s',
    ]);
    // Nothing during the settle period: it passes; and without settling the late file is missed.
    expect((await run(2, 60_000)).passed).toBe(true);
    expect((await run(0, 1_000)).passed).toBe(true);
  });

  it('WP-314f AC5 settleSeconds: an acks entry with count 0 fails when a match appears during the settle period', async () => {
    const run = async (after: number) => {
      const time = fakeTime();
      return runScenario(
        timedTarget(time.now, () => ({
          artifacts: [{ artifact: artifact({ ackState: 'expected' }), after }],
        })),
        await scenario({
          steps: [dropA],
          settleSeconds: 2,
          expect: { acks: [{ match: { direction: 'out' }, count: 0, ackState: 'expected' }] },
        }),
        time.options,
      );
    };
    expect((await run(1_500)).symptoms).toEqual([
      'acknowledgement of artifact direction=out: expected 0 matches, got 1 after settling 2 s',
    ]);
    expect((await run(5_000)).passed).toBe(true);
  });

  it('WP-314f AC5 work that starts during the settle period is polled until idle and settled again', async () => {
    const time = fakeTime();
    const result = await runScenario(
      timedTarget(time.now, () => ({
        artifacts: [{ artifact: artifact({ status: 'processing' }), after: 1_000 }],
      })),
      await scenario({ steps: [dropA], settleSeconds: 2, timeBudgetSeconds: 5 }),
      time.options,
    );
    expect(result.symptoms).toEqual(['artifacts still queued or processing after 5 s']);
  });

  it('WP-314f AC5 work that starts during the settle period, goes idle, and settles again passes', async () => {
    const time = fakeTime();
    const result = await runScenario(
      timedTarget(time.now, () => ({
        artifacts: [
          // Shows during the first settle period (0-2 s), and is done at 3 s.
          { artifact: artifact({ status: 'processing' }), after: 1_000, until: 3_000 },
          { artifact: artifact({}), after: 3_000 },
        ],
      })),
      await scenario({ steps: [dropA], settleSeconds: 2, timeBudgetSeconds: 10 }),
      time.options,
    );
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    // Idle at 3 s, then a second settle period of 2 s.
    expect(time.now() - 1_000_000).toBeGreaterThanOrEqual(5_000);
  });

  it('WP-314f AC6 a step kind or feature this build lacks fails at setup and never passes', async () => {
    const steps: Record<string, unknown>[] = [
      { do: 'action', action: 'runRoute', target: { route: 'r' } },
      { do: 'console', journey: [{ audit: {} }] },
      { do: 'fault', fault: 'worker', state: 'stopped' },
      { do: 'clock', advanceSeconds: 60 },
      { do: 'housekeeping' },
    ];
    for (const step of steps) {
      const time = fakeTime();
      const target = timedTarget(time.now);
      const result = await runScenario(
        target,
        await scenario({ steps: [dropA, step] }),
        time.options,
      );
      expect(result).toMatchObject({
        passed: false,
        symptoms: [`setup failed: step ${step.do} is not supported by this runner yet`],
      });
      expect(target.opened()).toBe(0);
    }
    const time = fakeTime();
    const gated = await runScenario(
      timedTarget(time.now),
      await scenario({
        steps: [dropA],
        tenant: { settings: {} },
        expect: { runs: [{ match: {} }] },
      }),
      time.options,
    );
    expect(gated.symptoms).toEqual([
      'setup failed: tenant.settings is not supported by this runner yet',
      'setup failed: expect.runs is not supported by this runner yet',
    ]);
  });
});

describe('report (CR-037 section 15, WP-314f)', () => {
  it('WP-314f AC1 a format 1 result and report carry no step field', () => {
    const report = buildReport(
      [
        {
          name: 'one',
          description: 'd',
          set: 'A',
          critical: true,
          passed: false,
          symptoms: ['x'],
        },
      ],
      'local',
    );
    expect(report.sets[0]?.failures).toEqual([
      { scenario: 'one', description: 'd', symptoms: ['x'] },
    ]);
  });
});
