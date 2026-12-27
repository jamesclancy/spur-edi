import { randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryConfigSnapshots,
  MemoryMailer,
  MemorySearchIndex,
  MemorySecretStore,
  TestClock,
} from '@spur/adapters-local';
import { createWebhookClient } from '@spur/channels';
import { type AlertRule, SpurError } from '@spur/domain';
import type { Artifact, ConfigSnapshots, TrackingStore } from '@spur/ports';
import { makeConfig } from '@spur/ports/contract';
import type { TrackingChangeRecord } from '@spur/search';
import { keys } from '@spur/tracking';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  ALERT_DEADLINE_MS,
  ALERT_MAX_IN_FLIGHT,
  ALERTS_STATE_NAMESPACE,
  type AlertDeps,
  createAlertEvaluator,
} from '../src/alerts.ts';
import { createStreamsHandler } from '../src/streams.ts';
import { artifactItem, streamRecord, TENANT_A, TENANT_B, WINDOW } from './support.ts';

const NOW = '2026-11-20T10:01:00.000Z';
const P = '0190a000-0000-7000-8000-0000000000c1';
const Q = '0190a000-0000-7000-8000-0000000000c2';
const PAYLOAD = 'UNB+UNOA:3+SECRET-PAYLOAD-TEXT';
const HOOK_URL = 'https://hooks.example.com/services/T000/B000/secret-token';
const HOOK_REF = `alert/${TENANT_A}/0190a000-0000-7000-8000-0000000000e1`;

const emailRule = (name: string, on: AlertRule['on']): AlertRule => ({
  name,
  on,
  notify: { kind: 'email', to: ['ops@example.com'] },
});
const hookRule = (name: string, on: AlertRule['on'], ref?: string): AlertRule => ({
  name,
  on,
  notify: { kind: 'webhook', ...(ref === undefined ? {} : { urlSecretRef: ref }) },
});

/** A change of one artifact from `before` to `after`, as both entry points deliver it. */
function change(
  tenantId: string,
  after: Partial<Artifact>,
  before: Partial<Artifact> = {},
): TrackingChangeRecord {
  const id = after.id ?? randomUUID();
  const newImage = artifactItem(tenantId, { id, updatedAt: NOW, ...after });
  const oldImage = artifactItem(tenantId, { id, ...before });
  return { eventName: 'MODIFY', keys: keys.artifact(tenantId, id), newImage, oldImage };
}
const failed = (code: string, partner = P): Partial<Artifact> => ({
  status: 'error',
  fromPartnerId: partner,
  error: { code: code as never, message: `bad segment ${PAYLOAD}` },
});

interface Hook {
  url: string;
  body: unknown;
}

function setup(rules: AlertRule[], options: { hook?: (n: number) => Promise<void> } = {}) {
  const clock = new TestClock(NOW);
  const tracking = createMemoryTrackingStore({ clock });
  const config = new MemoryConfigSnapshots();
  const secrets = new MemorySecretStore();
  const mailer = new MemoryMailer();
  const hooks: Hook[] = [];
  const timeouts: number[] = [];
  const lines: string[] = [];
  const metrics: [string, number][] = [];
  const log = (level: string) => (message: string, data?: Record<string, unknown>) =>
    lines.push(JSON.stringify({ level, message, ...data }));
  const deps: AlertDeps = {
    config,
    tracking,
    secrets,
    mailer,
    webhooks: {
      async postJson(url, body, timeoutMs) {
        hooks.push({ url, body });
        timeouts.push(timeoutMs);
        await options.hook?.(hooks.length);
      },
    },
    clock,
    metrics: { emit: (name, value) => metrics.push([name, value]) },
    logger: { warn: log('warn'), error: log('error') },
    consoleUrl: 'https://console.example.com/',
  };
  const publish = async (tenantId: string, alertRules: AlertRule[]) => {
    await config.publish(tenantId, { ...makeConfig(tenantId, 'c'), alertRules });
  };
  return {
    deps,
    clock,
    tracking,
    config,
    secrets,
    mailer,
    hooks,
    timeouts,
    lines,
    metrics,
    publish,
    rules,
  };
}

async function ready(rules: AlertRule[], options?: Parameters<typeof setup>[1]) {
  const s = setup(rules, options);
  await s.publish(TENANT_A, rules);
  await s.secrets.put(HOOK_REF, { url: HOOK_URL });
  return { ...s, evaluate: createAlertEvaluator(s.deps) };
}

describe('WP-713 alert rule matching (CR-042)', () => {
  it('WP-713 AC1 CR-042 open point 2 an error PARSE_SYNTAX for partner P matches [PARSE_SYNTAX] and P, not [PARSE_SYNTAX] and Q', async () => {
    const s = await ready([
      emailRule('syntax-p', { errorCodes: ['PARSE_SYNTAX'], partnerIds: [P] }),
      emailRule('syntax-q', { errorCodes: ['PARSE_SYNTAX'], partnerIds: [Q] }),
      emailRule('mapping-p', { errorCodes: ['MAPPING_ERROR'], partnerIds: [P] }),
    ]);
    await s.evaluate([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(s.mailer.sent.map((m) => m.subject)).toEqual(['Spur alert: syntax-p']);
  });

  it('WP-713 AC2 REQ-ACK-004 an ackState change to overdue triggers an ackOverdue rule', async () => {
    const s = await ready([
      emailRule('overdue', { ackOverdue: true }),
      emailRule('overdue-q', { ackOverdue: true, partnerIds: [Q] }),
    ]);
    const id = randomUUID();
    const sent = { id, direction: 'out' as const, toPartnerId: P, ackState: 'expected' as const };
    await s.evaluate([change(TENANT_A, { ...sent, ackState: 'overdue' }, sent)]);
    expect(s.mailer.sent.map((m) => m.subject)).toEqual(['Spur alert: overdue']);
    expect(s.mailer.sent[0]?.text).toContain('Error code: ACK_OVERDUE');
  });

  it('WP-713 AC2 only a change into error or overdue matches: staying there, or other changes, do not', async () => {
    const s = await ready([emailRule('any-p', { partnerIds: [P] })]);
    await s.evaluate([
      change(TENANT_A, failed('PARSE_SYNTAX'), failed('PARSE_SYNTAX')),
      change(TENANT_A, { status: 'ok', fromPartnerId: P }),
      { eventName: 'REMOVE', keys: keys.artifact(TENANT_A, randomUUID()) },
    ]);
    expect(s.mailer.sent).toEqual([]);
  });
});

describe('WP-713 review round 1: matching gaps', () => {
  it('WP-713 AC2 an artifact that stays overdue does not alert again', async () => {
    const s = await ready([emailRule('overdue', { ackOverdue: true })]);
    const overdue = { direction: 'out' as const, toPartnerId: P, ackState: 'overdue' as const };
    await s.evaluate([change(TENANT_A, overdue, overdue)]);
    expect(s.mailer.sent).toEqual([]);
  });

  it('WP-713 AC2 CR-042 open point 2 ackOverdue with other conditions needs all of them', async () => {
    const s = await ready([
      emailRule('overdue-p', { ackOverdue: true, partnerIds: [P] }),
      emailRule('syntax-overdue', { errorCodes: ['PARSE_SYNTAX'], ackOverdue: true }),
    ]);
    // An error for P is not an overdue acknowledgement.
    await s.evaluate([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(s.mailer.sent).toEqual([]);
    // An overdue acknowledgement for P without an error matches only the first rule.
    const sent = { direction: 'out' as const, toPartnerId: P, ackState: 'expected' as const };
    await s.evaluate([change(TENANT_A, { ...sent, ackState: 'overdue' }, sent)]);
    expect(s.mailer.sent.map((m) => m.subject)).toEqual(['Spur alert: overdue-p']);
  });
});

describe('WP-713 throttle (CR-042 open point 3, REQ-ST-001)', () => {
  it('WP-713 AC3 100 matching changes within 15 minutes give one notification per rule', async () => {
    const s = await ready([
      emailRule('syntax', { errorCodes: ['PARSE_SYNTAX'] }),
      hookRule('hook', { partnerIds: [P] }, HOOK_REF),
    ]);
    const batch = () => Array.from({ length: 50 }, () => change(TENANT_A, failed('PARSE_SYNTAX')));
    await s.evaluate(batch());
    s.clock.advanceSeconds(10 * 60);
    await s.evaluate(batch());
    expect(s.mailer.sent).toHaveLength(1);
    expect(s.hooks).toHaveLength(1);
    const entry = await s.tracking.getState(TENANT_A, ALERTS_STATE_NAMESPACE, 'syntax');
    expect(entry?.value).toBe('2026-11-20T10:00:00.000Z');
    // The next window notifies again.
    s.clock.advanceSeconds(5 * 60);
    await s.evaluate(batch());
    expect(s.mailer.sent).toHaveLength(2);
  });

  it('WP-713 AC3 two indexer instances racing on the same window send one notification', async () => {
    const s = await ready([emailRule('syntax', { errorCodes: ['PARSE_SYNTAX'] })]);
    const other = createAlertEvaluator(s.deps);
    await Promise.all([
      s.evaluate([change(TENANT_A, failed('PARSE_SYNTAX'))]),
      other([change(TENANT_A, failed('PARSE_SYNTAX'))]),
    ]);
    expect(s.mailer.sent).toHaveLength(1);
    expect(s.lines).toEqual([]);
  });
});

describe('WP-713 notifications carry no payload content (REQ-CON-008)', () => {
  it('WP-713 AC4 the email names the rule, artifact id, error code, partner, time and console link', async () => {
    const s = await ready([emailRule('syntax', { errorCodes: ['PARSE_SYNTAX'] })]);
    const id = randomUUID();
    await s.evaluate([change(TENANT_A, { id, ...failed('PARSE_SYNTAX') })]);
    const [mail] = s.mailer.sent;
    expect(mail?.to).toEqual(['ops@example.com']);
    const link = `https://console.example.com/t/${TENANT_A}/errors?code=PARSE_SYNTAX&partnerId=${P}`;
    for (const part of ['Rule: syntax', id, 'PARSE_SYNTAX', P, NOW, link]) {
      expect(mail?.text).toContain(part);
    }
    expect(JSON.stringify(mail)).not.toContain('SECRET-PAYLOAD');
    expect(JSON.stringify(mail)).not.toContain('bad segment');
  });

  it('WP-713 AC5 the webhook gets the CR-042 JSON body', async () => {
    const s = await ready([hookRule('hook', { errorCodes: ['PARSE_SYNTAX'] }, HOOK_REF)]);
    const id = randomUUID();
    await s.evaluate([change(TENANT_A, { id, ...failed('PARSE_SYNTAX') })]);
    expect(s.hooks).toEqual([
      {
        url: HOOK_URL,
        body: {
          text: expect.stringContaining(`artifact ${id}, error PARSE_SYNTAX, partner ${P}`),
          spur: {
            rule: 'hook',
            tenant: TENANT_A,
            artifactId: id,
            errorCode: 'PARSE_SYNTAX',
            partnerId: P,
            at: NOW,
            consoleUrl: `https://console.example.com/t/${TENANT_A}/errors?code=PARSE_SYNTAX&partnerId=${P}`,
          },
        },
      },
    ]);
    expect(JSON.stringify(s.hooks)).not.toContain('SECRET-PAYLOAD');
    // CR-042: a 5-second timeout per attempt.
    expect(s.timeouts).toEqual([5_000]);
  });
});

describe('WP-713 delivery failures', () => {
  it('WP-713 AC5 REQ-SEC-012 under aws a URL that resolves to a private address is refused and logged, not sent', async () => {
    const s = setup([]);
    await s.publish(TENANT_A, [hookRule('hook', { errorCodes: ['PARSE_SYNTAX'] }, HOOK_REF)]);
    await s.secrets.put(HOOK_REF, { url: HOOK_URL });
    let lookups = 0;
    const webhooks = createWebhookClient(
      { enforce: true, allowedNetworks: [] },
      {
        resolve: async () => {
          lookups += 1;
          return [{ address: '10.1.2.3', family: 4 }];
        },
      },
    );
    await createAlertEvaluator({ ...s.deps, webhooks })([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    await webhooks.close();
    // A refusal is final: no second attempt.
    expect(lookups).toBe(1);
    expect(s.lines.map((l) => JSON.parse(l))).toEqual([
      {
        level: 'warn',
        message: 'alert.delivery_failed',
        rule: 'hook',
        code: 'CHANNEL_UNREACHABLE',
      },
    ]);
    expect(s.metrics).toEqual([['AlertDeliveryFailures', 1]]);
    expect(s.lines.join()).not.toContain('hooks.example.com');
  });

  it('WP-713 AC6 a webhook that times out is retried once, then logged and counted; the batch succeeds and the index is updated', async () => {
    const s = await ready([hookRule('hook', { errorCodes: ['PARSE_SYNTAX'] }, HOOK_REF)], {
      hook: async () => {
        throw new SpurError('CHANNEL_UNREACHABLE', 'The remote did not answer in time');
      },
    });
    const search = new MemorySearchIndex();
    const handler = createStreamsHandler({
      search,
      clock: s.clock,
      metrics: { emit() {} },
      logger: s.deps.logger,
      alerts: s.evaluate,
    });
    const item = artifactItem(TENANT_A, { ...failed('PARSE_SYNTAX'), updatedAt: NOW });
    expect(await handler({ Records: [streamRecord('1', item)] })).toEqual({
      batchItemFailures: [],
    });
    expect(s.hooks).toHaveLength(2);
    expect(s.lines.map((l) => JSON.parse(l))).toEqual([
      {
        level: 'warn',
        message: 'alert.delivery_failed',
        rule: 'hook',
        code: 'CHANNEL_UNREACHABLE',
      },
    ]);
    expect(s.metrics).toEqual([['AlertDeliveryFailures', 1]]);
    expect((await search.query(TENANT_A, WINDOW, {})).totalCount).toBe(1);
  });

  it('WP-713 AC6 a webhook that answers 500 once is retried and nothing is logged', async () => {
    const s = await ready([hookRule('hook', { errorCodes: ['PARSE_SYNTAX'] }, HOOK_REF)], {
      hook: async (n) => {
        if (n === 1)
          throw new SpurError('CHANNEL_REJECTED', 'refused', { details: { status: 500 } });
      },
    });
    await s.evaluate([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(s.hooks).toHaveLength(2);
    expect(s.lines).toEqual([]);
    expect(s.metrics).toEqual([]);
  });

  it('WP-713 AC6 an email that fails twice is logged and counted, and a snapshot that fails to load never throws', async () => {
    const s = await ready([emailRule('syntax', { errorCodes: ['PARSE_SYNTAX'] })]);
    let sends = 0;
    const mailer = {
      send: async () => {
        sends += 1;
        throw new SpurError('INTERNAL', 'SES failed');
      },
    };
    await createAlertEvaluator({ ...s.deps, mailer })([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(sends).toBe(2);
    expect(s.metrics).toEqual([['AlertDeliveryFailures', 1]]);
    const config = { current: async () => Promise.reject(new SpurError('INTERNAL', 'S3 down')) };
    await createAlertEvaluator({ ...s.deps, config })([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(JSON.parse(s.lines.at(-1) ?? '')).toMatchObject({
      message: 'alert.evaluation_failed',
      tenantId: TENANT_A,
      code: 'INTERNAL',
    });
  });
});

describe('WP-713 review round 1: bounded evaluation time (CR-042, AC6)', () => {
  it('WP-713 AC6 many rules at a slow host: the batch finishes within the deadline and succeeds; cut-off rules are logged and counted', async () => {
    const rules = Array.from({ length: 20 }, (_, n) =>
      hookRule(`slow-${n}`, { partnerIds: [P] }, HOOK_REF),
    );
    const s = await ready(rules, { hook: () => new Promise<void>(() => {}) });
    const search = new MemorySearchIndex();
    const handler = createStreamsHandler({
      search,
      clock: s.clock,
      metrics: { emit() {} },
      logger: s.deps.logger,
      alerts: createAlertEvaluator({ ...s.deps, deadlineMs: 300 }),
    });
    const item = artifactItem(TENANT_A, { ...failed('PARSE_SYNTAX'), updatedAt: NOW });
    const started = performance.now();
    expect(await handler({ Records: [streamRecord('1', item)] })).toEqual({
      batchItemFailures: [],
    });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(1_500);
    // Sent concurrently, up to the cap of 16; the other four never start.
    expect(s.hooks).toHaveLength(16);
    // Each attempt's timeout is cut to the time left.
    for (const t of s.timeouts) expect(t).toBeLessThanOrEqual(300);
    expect(s.metrics).toEqual(rules.map(() => ['AlertDeliveryFailures', 1]));
    const logged = s.lines.map((l) => JSON.parse(l));
    expect(logged).toHaveLength(20);
    expect(logged[0]).toEqual({
      level: 'warn',
      message: 'alert.delivery_failed',
      rule: expect.stringMatching(/^slow-/),
      code: 'CHANNEL_UNREACHABLE',
      reason: 'deadline',
    });
    expect(s.lines.join()).not.toContain('hooks.example.com');
    expect((await search.query(TENANT_A, WINDOW, {})).totalCount).toBe(1);
  });

  it('WP-713 AC6 a throttle write that fails for another reason is counted for that rule only', async () => {
    const s = await ready([
      emailRule('first', { partnerIds: [P] }),
      emailRule('second', { partnerIds: [P] }),
    ]);
    const tracking = {
      getState: s.tracking.getState.bind(s.tracking),
      putState: async (...a: Parameters<TrackingStore['putState']>) => {
        if (a[1].key === 'first') throw new SpurError('INTERNAL', 'throttled');
        return s.tracking.putState(...a);
      },
    };
    await createAlertEvaluator({ ...s.deps, tracking })([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(s.mailer.sent.map((m) => m.subject)).toEqual(['Spur alert: second']);
    expect(s.lines.map((l) => JSON.parse(l))).toEqual([
      { level: 'warn', message: 'alert.delivery_failed', rule: 'first', code: 'INTERNAL' },
    ]);
    expect(s.metrics).toEqual([['AlertDeliveryFailures', 1]]);
  });

  it('WP-713 AC3 AC6 a rule cut off while reading its throttle writes no throttle and sends nothing, even later', async () => {
    const s = await ready([emailRule('late', { partnerIds: [P] })]);
    const tracking = {
      getState: async (...a: Parameters<TrackingStore['getState']>) => {
        await new Promise((r) => setTimeout(r, 150));
        return s.tracking.getState(...a);
      },
      putState: s.tracking.putState.bind(s.tracking),
    };
    await createAlertEvaluator({ ...s.deps, tracking, deadlineMs: 30 })([
      change(TENANT_A, failed('PARSE_SYNTAX')),
    ]);
    await new Promise((r) => setTimeout(r, 300));
    expect(await s.tracking.getState(TENANT_A, ALERTS_STATE_NAMESPACE, 'late')).toBeNull();
    expect(s.mailer.sent).toEqual([]);
    expect(s.metrics).toEqual([['AlertDeliveryFailures', 1]]);
    expect(s.lines).toHaveLength(1);
  });

  it('WP-713 AC6 a send that fails after the deadline is not retried and not counted again', async () => {
    const s = await ready([hookRule('late', { partnerIds: [P] }, HOOK_REF)], {
      hook: async () => {
        await new Promise((r) => setTimeout(r, 120));
        throw new SpurError('CHANNEL_UNREACHABLE', 'The remote did not answer in time');
      },
    });
    await createAlertEvaluator({ ...s.deps, deadlineMs: 40 })([
      change(TENANT_A, failed('PARSE_SYNTAX')),
    ]);
    await new Promise((r) => setTimeout(r, 400));
    expect(s.hooks).toHaveLength(1);
    expect(s.metrics).toEqual([['AlertDeliveryFailures', 1]]);
    expect(s.lines).toHaveLength(1);
  });

  it('WP-713 AC6 the webhook is given an abort signal that the deadline fires', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    let reached!: () => void;
    const posted = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const s = await ready([hookRule('hook', { partnerIds: [P] }, HOOK_REF)]);
    const webhooks = {
      postJson: (_u: string, _b: unknown, _t: number, signal?: AbortSignal) => {
        signals.push(signal);
        reached();
        return new Promise<void>(() => {});
      },
    };
    // The deadline timer only fires when the test advances it, so a busy runner cannot let it fire
    // before the webhook is called. Only the timers are faked; the memory stores use none.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Runs even when the test times out on `posted`, so the next test gets real timers.
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const evaluation = createAlertEvaluator({ ...s.deps, webhooks, deadlineMs: 30 })([
      change(TENANT_A, failed('PARSE_SYNTAX')),
    ]);
    await posted;
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(30);
    await evaluation;
    expect(signals[0]?.aborted).toBe(true);
  });

  it('WP-713 AC6 at most the cap of notifications is in flight; queued rules never start and each rule is counted once', async () => {
    const rules = Array.from({ length: 40 }, (_, n) =>
      hookRule(`hang-${n}`, { partnerIds: [P] }, HOOK_REF),
    );
    let inFlight = 0;
    let most = 0;
    const s = await ready(rules, {
      hook: () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        return new Promise<void>(() => {});
      },
    });
    const started = performance.now();
    await createAlertEvaluator({ ...s.deps, deadlineMs: 200, maxInFlight: 6 })([
      change(TENANT_A, failed('PARSE_SYNTAX')),
    ]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(most).toBe(6);
    expect(s.hooks).toHaveLength(6);
    await new Promise((r) => setTimeout(r, 100));
    expect(s.hooks).toHaveLength(6);
    expect(s.metrics).toHaveLength(40);
    const names = s.lines.map((l) => JSON.parse(l).rule).sort();
    expect(names).toEqual(rules.map((r) => r.name).sort());
  });

  it('WP-713 the default cap is 16 notifications in flight per batch', () => {
    expect(ALERT_MAX_IN_FLIGHT).toBe(16);
  });

  it('WP-713 the default deadline stays well below the indexer function timeout', () => {
    expect(ALERT_DEADLINE_MS).toBe(20_000);
  });
});

describe('WP-713 webhook secrets (Q-805, Q-806)', () => {
  it('WP-713 AC11 Q-806 a secret ref whose tenant segment is not the snapshot tenant is refused and nothing is sent', async () => {
    const foreign = `alert/${TENANT_B}/0190a000-0000-7000-8000-0000000000e2`;
    const s = await ready([hookRule('hook', { errorCodes: ['PARSE_SYNTAX'] }, foreign)]);
    await s.secrets.put(foreign, { url: HOOK_URL });
    const reads: string[] = [];
    const secrets = {
      get: (ref: string) => {
        reads.push(ref);
        return s.secrets.get(ref);
      },
    };
    await createAlertEvaluator({ ...s.deps, secrets })([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(reads).toEqual([]);
    expect(s.hooks).toEqual([]);
    expect(s.lines.map((l) => JSON.parse(l))).toEqual([
      { level: 'warn', message: 'alert.delivery_failed', rule: 'hook', code: 'CONFIG_INVALID' },
    ]);
  });

  it('WP-713 AC12 Q-805 a missing or empty webhook secret means no webhook', async () => {
    const refs = {
      unset: undefined,
      unknown: `alert/${TENANT_A}/0190a000-0000-7000-8000-0000000000e3`,
      dropped: `alert/${TENANT_A}/0190a000-0000-7000-8000-0000000000e4`,
      blank: `alert/${TENANT_A}/0190a000-0000-7000-8000-0000000000e5`,
    };
    const s = await ready(
      Object.entries(refs).map(([name, ref]) => hookRule(name, { partnerIds: [P] }, ref)),
    );
    await s.secrets.put(refs.dropped, {});
    await s.secrets.put(refs.blank, { url: '' });
    await s.evaluate([change(TENANT_A, failed('PARSE_SYNTAX'))]);
    expect(s.hooks).toEqual([]);
    expect(s.lines).toEqual([]);
    for (const name of Object.keys(refs)) {
      expect(await s.tracking.getState(TENANT_A, ALERTS_STATE_NAMESPACE, name)).toBeNull();
    }
  });
});

describe('WP-713 performance guard', () => {
  /** Counts the port calls alerts make. */
  function counting(s: ReturnType<typeof setup>) {
    const calls = { current: 0, getState: 0, putState: 0 };
    const config: Pick<ConfigSnapshots, 'current'> = {
      current: (t) => {
        calls.current++;
        return s.config.current(t);
      },
    };
    const tracking: Pick<TrackingStore, 'getState' | 'putState'> = {
      getState: (...a) => {
        calls.getState++;
        return s.tracking.getState(...a);
      },
      putState: (...a) => {
        calls.putState++;
        return s.tracking.putState(...a);
      },
    };
    return { calls, evaluate: createAlertEvaluator({ ...s.deps, config, tracking }) };
  }

  it('WP-713 AC7 a tenant without rules adds no state reads or writes, and no snapshot read unless a change enters error or overdue', async () => {
    const s = setup([]);
    await s.publish(TENANT_B, []);
    const { calls, evaluate } = counting(s);
    await evaluate(Array.from({ length: 100 }, () => change(TENANT_B, { status: 'ok' })));
    expect(calls).toEqual({ current: 0, getState: 0, putState: 0 });
    await evaluate(Array.from({ length: 100 }, () => change(TENANT_B, failed('PARSE_SYNTAX'))));
    // Q-857: one snapshot read per tenant and batch, served from the cache by version.
    expect(calls).toEqual({ current: 1, getState: 0, putState: 0 });
  });

  it('WP-713 AC7 a tenant without a snapshot is skipped quietly', async () => {
    const s = setup([]);
    const { calls, evaluate } = counting(s);
    await evaluate([change(TENANT_B, failed('PARSE_SYNTAX'))]);
    expect(calls).toEqual({ current: 1, getState: 0, putState: 0 });
    expect(s.lines).toEqual([]);
  });
});
