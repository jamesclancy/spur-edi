import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { SystemClock } from '@spur/adapters-local';
import type { Clock } from '@spur/ports';
import { REQUEST_TIMEOUT_MS, sessionClosed, sleepUnless } from './abort.ts';
import { cannotRun, refuseHostedMcp, rootOf } from './capabilities.ts';
import {
  artifactSymptoms,
  busy,
  finalOutboundSymptoms,
  type Outbound,
  outboundSymptoms,
} from './checks.ts';
import { grammarBook } from './compare/grammars.ts';
import type { ConsoleRunner, ConsoleScenario } from './console/index.ts';
import { UsageError } from './errors.ts';
import { faultChannels } from './faults.ts';
import type { Feature } from './features.ts';
import type { Expect2 } from './format2.ts';
import { insideFolder, type Scenario, type SetId } from './manifest.ts';
import { mcpKeys, setMcpPayloadAccess } from './mcp.ts';
import { needsEvents, type Observations, observationSymptoms } from './observations.ts';
import { resolver, runSteps, safe } from './steps.ts';
import {
  type ArtifactView,
  type ChannelBinding,
  cleanupOf,
  type Session,
  SetupError,
  type Target,
} from './target.ts';
import {
  createSubscriptions,
  deleteSubscriptions,
  type Subscription,
  webhookSymptoms,
} from './webhooks.ts';

export interface ScenarioResult {
  name: string;
  /** The manifest's one-line description; the format shows it in the report. */
  description: string;
  set: SetId;
  critical: boolean;
  passed: boolean;
  /** Why it failed: scenario-level symptoms only (section 17 reporting rule). */
  symptoms: string[];
  /** The number of the step that failed, when one did (format 2, CR-037 section 15). */
  step?: number;
  /** What remained of the tenant's clean-up on `aws` (WP-608f, Q-883); never changes `passed`. */
  cleanup?: string[];
}

export interface RunOptions {
  /** How often expectations are read. Default 500 ms. */
  pollMs?: number;
  /** Default the system clock. */
  clock?: Clock;
  /** How the runner waits between polls, steps and the settle period; default real time. */
  sleep?: (ms: number) => Promise<void>;
  /** The feature gate; default this build's table (features.ts). */
  features?: Readonly<Record<Feature, boolean>>;
  /** Console journeys (WP-314m); without it a `console` step fails. */
  console?: ConsoleRunner;
  /**
   * WP-608j: how long past the time budget the runner waits for reads still pending (one request
   * bound, default 30 s); then the scenario fails with `TIMEOUT`.
   */
  readBoundMs?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** `pause`, ended early when `signal` aborts (WP-608j: the session closed). */
function pauseUnless(
  pause: ((ms: number) => Promise<void>) | undefined,
  signal: AbortSignal | undefined,
): (ms: number) => Promise<void> {
  if (signal === undefined) return pause ?? sleep;
  if (pause === undefined) return (ms) => sleepUnless(ms, signal);
  return (ms) =>
    signal.aborted
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          // Removed when the pause ends first, so a long poll loop does not pile listeners up.
          const done = () => {
            signal.removeEventListener('abort', done);
            resolve();
          };
          signal.addEventListener('abort', done);
          void pause(ms).then(done);
        });
}

/**
 * `work`, or a `TIMEOUT` failure after `ms` (WP-608j deliverable 5): a read that would end after
 * the deadline is not waited for beyond it plus one request bound. Real time, as the requests'
 * own bounds are: a test's instant `sleep` must not end reads that are still answering.
 */
function readWithin<T>(work: Promise<T>, ms: number, boundMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new SetupError(
            `the reads did not end within the time budget (TIMEOUT after ${boundMs / 1000} s)`,
          ),
        ),
      Math.max(0, ms),
    );
  });
  late.catch(() => {});
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The `expect` of a manifest and of its wait steps, for format 2; none for format 1. */
function observationsOf(scenario: Scenario): Partial<Expect2>[] {
  const m = scenario.manifest;
  if (m.format !== 2) return [];
  return [m.expect, ...(m.steps ?? []).flatMap((s) => (s.do === 'wait' ? [s.until] : []))];
}

/** Every channel code a manifest names, and those it only observes the health of (WP-314h). */
export function channelsOf(scenario: Scenario): { channels: string[]; observeOnly: string[] } {
  const m = scenario.manifest;
  const observations = observationsOf(scenario);
  const touched = new Set([
    ...(m.inbound ?? []).map((i) => i.channel),
    ...(m.format === 2 ? (m.steps ?? []).flatMap((s) => (s.do === 'drop' ? [s.channel] : [])) : []),
    ...(m.expect.outbound ?? []).map((o) => o.channel),
    ...(m.expect.extraOutbound ?? []).map((o) => o.channel),
    ...observations.flatMap((e) => [
      ...(e.remote ?? []).map((r) => r.channel),
      ...(e.outbound ?? []).map((o) => o.channel),
    ]),
    // WP-314n: channels with faults are reached through their twins.
    ...(m.format === 2 ? faultChannels(m) : []),
    // WP-314g: bound and prepared channels are reached through their twins.
    ...(m.format === 2 ? Object.keys(m.channels ?? {}) : []),
  ]);
  // SPEC-Q-546: a channel the manifest names only for its health is never logged in to by the
  // runner, so a scenario can give it a wrong secret.
  const health = new Set(observations.flatMap((e) => (e.channels ?? []).map((c) => c.channel)));
  const channels = [...new Set([...touched, ...Object.keys(m.secrets ?? {}), ...health])];
  return { channels, observeOnly: channels.filter((c) => health.has(c) && !touched.has(c)) };
}

/** The manifest's `channels` with the prepared files read from the scenario folder (WP-314g). */
async function bindingsOf(
  channels: NonNullable<Extract<Scenario['manifest'], { format: 2 }>['channels']>,
  file: (rel: string) => Promise<Buffer>,
): Promise<Record<string, ChannelBinding>> {
  const out: Record<string, ChannelBinding> = {};
  for (const [code, binding] of Object.entries(channels)) {
    const prepare = binding.prepare;
    out[code] = {
      ...(binding.settings === undefined ? {} : { settings: binding.settings }),
      ...(prepare === undefined
        ? {}
        : {
            prepare: {
              folders: prepare.folders ?? [],
              files: await Promise.all(
                (prepare.files ?? []).map(async (f) => ({
                  name: f.name,
                  folder: f.folder,
                  bytes: await file(f.file),
                })),
              ),
            },
          }),
    };
  }
  return out;
}

async function observe(
  session: Session,
  events: boolean,
): Promise<{ outbound: Outbound; artifacts: ArtifactView[] }> {
  const outbound = new Map<string, Awaited<ReturnType<Session['outbound']>>>();
  for (const channel of session.outboundChannels)
    outbound.set(channel, await session.outbound(channel));
  return { outbound, artifacts: await session.artifacts(events ? { events } : undefined) };
}

/**
 * Runs one scenario on a fresh tenant of `target` (specs/holdout-format.md): applies its bundle
 * and secrets, drops the inbound files in order with their delays, and polls the expectations
 * until all hold and the tenant is idle, or the time budget from the first drop passes.
 */
export async function runScenario(
  target: Target,
  scenario: Scenario,
  options: RunOptions = {},
): Promise<ScenarioResult> {
  const clock = options.clock ?? new SystemClock();
  const now = () => clock.now().getTime();
  const pollMs = options.pollMs ?? 500;
  const readBoundMs = options.readBoundMs ?? REQUEST_TIMEOUT_MS;
  let pause = options.sleep ?? sleep;
  const m = scenario.manifest;
  /** The last result made: the clean-up's remains are added to it when the session closes. */
  let last: ScenarioResult | undefined;
  const result = (symptoms: string[], step?: number): ScenarioResult => {
    last = {
      name: scenario.name,
      description: m.description,
      set: scenario.set,
      critical: scenario.critical,
      passed: symptoms.length === 0,
      symptoms,
      ...(step === undefined ? {} : { step }),
    };
    return last;
  };
  const withCleanup = (r: ScenarioResult, cleanup: string[] | undefined): ScenarioResult => {
    if (cleanup !== undefined && cleanup.length > 0) r.cleanup = cleanup;
    return r;
  };
  const file = (rel: string) => readFile(insideFolder(scenario.folder, rel, scenario.name));
  let expected: Buffer[];
  try {
    expected = await Promise.all((m.expect.outbound ?? []).map((o) => file(o.file)));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`Scenario ${scenario.name}: an expected outbound file cannot be read`);
  }
  // CR-037 principles, CR-065 section 4: what the target cannot offer (a feature this build
  // lacks, a step, a twin, a token value or a secret) fails the scenario before any tenant exists.
  const named = channelsOf(scenario);
  refuseHostedMcp([scenario], { kind: target.kind ?? 'local', profile: target.profile });
  const reasons = await cannotRun(
    scenario,
    named.channels,
    { kind: target.kind ?? 'local', profile: target.profile },
    options.features,
  );
  if (reasons.length > 0) return result(reasons.map((r) => `setup failed: ${r}`));
  const steps = m.format === 2 ? m.steps : undefined;
  const settleMs = (m.format === 2 ? (m.settleSeconds ?? 0) : 0) * 1000;
  const captures = new Map<string, string>();
  const resolve = resolver(captures);

  // CR-037 section 14: grammars come from the bundle, read only when an entry names one.
  let bundle: Uint8Array | undefined;
  const grammars = grammarBook(() => bundle);
  let session: Session;
  try {
    bundle = await file(m.bundle);
    session = await target.open({
      name: scenario.name,
      bundle,
      secrets: m.secrets ?? {},
      ...named,
      ...(m.format === 2 && m.tenant !== undefined
        ? { tenantSettings: m.tenant.settings as Record<string, unknown> }
        : {}),
      ...(m.format === 2 && m.channels !== undefined
        ? { bindings: await bindingsOf(m.channels, file) }
        : {}),
      ...(m.format === 2 && faultChannels(m).length > 0 ? { faultChannels: faultChannels(m) } : {}),
      root: rootOf(scenario),
    });
  } catch (error) {
    return withCleanup(result([`setup failed: ${safe(error)}`]), cleanupOf(error));
  }
  // WP-608j: a closed session ends every pause, step delay and wait at once.
  pause = pauseUnless(options.sleep, session.signal);
  /** Set once the budget is known: reads are not waited for past it plus one request bound. */
  let readsUntil = Number.POSITIVE_INFINITY;
  const bound = <T>(work: Promise<T>): Promise<T> => {
    // A read once the session has closed is not waited for: the scenario ends at this check.
    if (session.signal?.aborted === true) {
      work.catch(() => {});
      return Promise.reject(sessionClosed('the scenario session'));
    }
    return readsUntil === Number.POSITIVE_INFINITY
      ? work
      : readWithin(work, readsUntil - now(), readBoundMs);
  };
  /** Unmet expectations and the outbound match, read once. */
  const observations: Observations = m.format === 2 ? m.expect : {};
  /** WP-837: the webhook subscriptions made for the scenario, deleted when it ends. */
  const subscriptions: Subscription[] = [];
  const hooks = m.format === 2 ? (m.webhooks ?? []) : [];
  /** WP-837b: the keys of the scenario's `mcp` steps, revoked when it ends (AC6). */
  const keys = steps?.some((s) => s.do === 'mcp') === true ? mcpKeys(session) : undefined;
  const evaluate = () => bound(evaluateOnce());
  const evaluateOnce = async () => {
    const seen = await observe(session, needsEvents(observations));
    const matched = outboundSymptoms(m, seen.outbound, expected, grammars);
    const unmet = [
      ...matched.symptoms,
      ...artifactSymptoms(m, seen.artifacts, resolve),
      // WP-314h: events, archives, remote files, runs and channel health (CR-037 section 13).
      ...(await observationSymptoms(
        { session, file, grammars, resolve },
        observations,
        seen.artifacts,
      )),
    ];
    // WP-837 (CR-093 section 3): a request that does not verify fails the scenario at once.
    const hooked =
      session.webhooks === undefined || subscriptions.length === 0
        ? { fatal: [], unmet: [] }
        : await webhookSymptoms(
            m.format === 2 ? (m.expect.webhooks ?? []) : [],
            subscriptions,
            session.webhooks,
            seen.artifacts,
            resolve,
          );
    return { ...seen, matched, unmet: [...unmet, ...hooked.unmet], fatal: hooked.fatal };
  };
  // WP-314m: the scenario's console server starts at its first journey and stops with it.
  const consoleScenario: ConsoleScenario | undefined = steps?.some((s) => s.do === 'console')
    ? options.console?.open(session)
    : undefined;
  // Ends the session for the drops: none after it, and no wait for a later drop's delay.
  const stop = new AbortController();
  try {
    if (hooks.length > 0) {
      try {
        await createSubscriptions(session, hooks, subscriptions);
      } catch (error) {
        return result([`setup failed: ${safe(error)}`]);
      }
    }
    // CR-093 section 5: the tenant's MCP payload setting, before the first step.
    if (m.format === 2 && m.tenantSettings !== undefined) {
      try {
        await setMcpPayloadAccess(session, m.tenantSettings.mcpPayloadAccess);
      } catch (error) {
        return result([`setup failed: tenantSettings: ${safe(error)}`]);
      }
    }
    const start = now();
    let deadline = start + m.timeBudgetSeconds * 1000;
    readsUntil = deadline + readBoundMs;
    let dropFailure: string | undefined;
    let dropped = false;
    let drops: Promise<void> = Promise.resolve();
    if (steps !== undefined) {
      // CR-037 section 3: the budget runs from the start of the first step.
      const failed = await runSteps(
        {
          session,
          file,
          now,
          sleep: pause,
          pollMs,
          deadline,
          bound,
          ...(session.signal === undefined ? {} : { signal: session.signal }),
          captures,
          grammars,
          ...(consoleScenario === undefined ? {} : { console: consoleScenario }),
          target: target.kind,
          ...(keys === undefined ? {} : { mcpKeys: keys }),
        },
        steps,
      );
      if (failed !== undefined) {
        // Expectations are still read once, so the report lists what did not hold.
        let unmet: string[] = [];
        try {
          const seen = await evaluate();
          unmet = [...seen.fatal, ...seen.unmet];
        } catch (error) {
          unmet = [`reading the stack failed: ${safe(error)}`];
        }
        return result([failed.symptom, ...unmet], failed.step);
      }
      dropped = true;
    } else {
      const inbound = m.inbound ?? [];
      deadline = start + (inbound[0]?.afterSeconds ?? 0) * 1000 + m.timeBudgetSeconds * 1000;
      readsUntil = deadline + readBoundMs;
      drops = (async () => {
        for (const item of inbound) {
          await sleepUnless(
            start + item.afterSeconds * 1000 - now(),
            session.signal === undefined
              ? stop.signal
              : AbortSignal.any([stop.signal, session.signal]),
          );
          // No drop into a session that has ended.
          if (stop.signal.aborted || session.signal?.aborted === true) return;
          await session.drop(item.channel, item.name ?? basename(item.file), await file(item.file));
        }
        dropped = true;
      })().catch((error: unknown) => {
        dropFailure = `dropping an inbound file failed: ${safe(error)}`;
      });
    }

    let unmet: string[] = [];
    for (;;) {
      if (dropFailure !== undefined) return result([dropFailure]);
      // Read before the observation starts: one that began while a drop was still running can
      // miss what that drop caused (a second delivery), so it never decides the result.
      const droppedBefore = dropped;
      let seen: Awaited<ReturnType<typeof evaluate>>;
      try {
        seen = await evaluate();
      } catch (error) {
        return result([`reading the stack failed: ${safe(error)}`]);
      }
      unmet = seen.unmet;
      if (seen.fatal.length > 0) return result(seen.fatal);
      if (droppedBefore && unmet.length === 0 && !busy(seen.artifacts)) {
        const final = finalOutboundSymptoms(m, seen.outbound, seen.matched.used);
        if (final.length > 0 || settleMs === 0) return result(final);
        // CR-037 section 3: wait, then every expectation must still hold.
        await pause(settleMs);
        let settled: Awaited<ReturnType<typeof evaluate>>;
        try {
          settled = await evaluate();
        } catch (error) {
          return result([`reading the stack failed: ${safe(error)}`]);
        }
        const after = [
          ...settled.fatal,
          ...settled.unmet,
          ...finalOutboundSymptoms(m, settled.outbound, settled.matched.used),
        ];
        if (after.length > 0) {
          return result(after.map((s) => `${s} after settling ${settleMs / 1000} s`));
        }
        if (!busy(settled.artifacts)) return result([]);
        // New work arrived during the settle period: poll until idle again, within the budget.
      }
      if (now() >= deadline) break;
      await pause(Math.min(pollMs, deadline - now()));
    }
    const allDropped = dropped;
    // The budget has passed: drops still waiting for their delay are skipped, not awaited.
    stop.abort();
    await drops;
    if (dropFailure !== undefined) return result([dropFailure]);
    const within = `within ${m.timeBudgetSeconds} s`;
    if (!allDropped) return result([`inbound files not all dropped ${within}`]);
    if (unmet.length === 0)
      return result([`artifacts still queued or processing after ${m.timeBudgetSeconds} s`]);
    // Section 17 time budget: what did not hold, and that the budget passed.
    return result(unmet.map((s) => `${s} ${within}`));
  } finally {
    stop.abort();
    await consoleScenario?.close().catch(() => {});
    // AC4: subscriptions go with the scenario, pass or fail, while the session can still call.
    const hooksLeft =
      hooks.length === 0 ? [] : await deleteSubscriptions(session, subscriptions).catch(() => []);
    // WP-837b AC6: the scenario's MCP keys are revoked, pass or fail.
    const keysLeft = (await keys?.revokeAll().catch(() => ['mcp keys not revoked'])) ?? [];
    const closed = await session.close().catch(() => undefined);
    if (last !== undefined)
      withCleanup(last, [...hooksLeft, ...keysLeft, ...(closed?.cleanup ?? [])]);
  }
}

/**
 * The gate of `exclusive: true` (CR-037 section 4): an exclusive scenario starts only when no other
 * runs, and none starts while it runs. Once one waits, no other scenario starts before it.
 */
export function exclusiveGate() {
  let running = 0;
  let exclusiveRunning = false;
  let exclusiveWaiting = 0;
  let waiters: (() => void)[] = [];
  const wait = () => new Promise<void>((resolve) => waiters.push(resolve));
  const wake = () => {
    const woken = waiters;
    waiters = [];
    for (const w of woken) w();
  };
  return {
    /** Waits for its turn; resolves to the release. The checks and the count change in one tick. */
    async enter(exclusive: boolean): Promise<() => void> {
      if (exclusive) {
        exclusiveWaiting++;
        while (running > 0) await wait();
        exclusiveWaiting--;
        exclusiveRunning = true;
      } else {
        while (exclusiveRunning || exclusiveWaiting > 0) await wait();
      }
      running++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        running--;
        if (exclusive) exclusiveRunning = false;
        wake();
      };
    },
  };
}

const isExclusive = (scenario: Scenario): boolean =>
  scenario.manifest.format === 2 && scenario.manifest.exclusive === true;

/** Runs scenarios with at most `concurrency` at a time; results keep the scenarios' order. */
export async function runScenarios(
  target: Target,
  scenarios: readonly Scenario[],
  concurrency = 1,
  options: RunOptions = {},
): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = new Array(scenarios.length);
  const gate = exclusiveGate();
  let next = 0;
  const worker = async () => {
    while (next < scenarios.length) {
      const i = next++;
      const scenario = scenarios[i] as Scenario;
      const release = await gate.enter(isExclusive(scenario));
      try {
        results[i] = await runScenario(target, scenario, options);
      } finally {
        release();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, scenarios.length)) }, worker),
  );
  return results;
}
