import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { SystemClock } from '@spur/adapters-local';
import type { Clock } from '@spur/ports';
import {
  artifactSymptoms,
  busy,
  finalOutboundSymptoms,
  type Outbound,
  outboundSymptoms,
} from './checks.ts';
import { UsageError } from './errors.ts';
import { insideFolder, type Scenario, type SetId } from './manifest.ts';
import { type ArtifactView, type Session, SetupError, type Target } from './target.ts';

export interface ScenarioResult {
  name: string;
  /** The manifest's one-line description; the format shows it in the report. */
  description: string;
  set: SetId;
  critical: boolean;
  passed: boolean;
  /** Why it failed: scenario-level symptoms only (section 17 reporting rule). */
  symptoms: string[];
}

export interface RunOptions {
  /** How often expectations are read. Default 500 ms. */
  pollMs?: number;
  /** Default the system clock. */
  clock?: Clock;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** Sleeps `ms`, or less when `stop` aborts first. */
const sleepUnless = (ms: number, stop: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    stop.addEventListener('abort', done);
  });

/** A safe description of a failure: SetupError messages only, never another error's text. */
const safe = (error: unknown): string =>
  error instanceof SetupError ? error.message : 'unexpected error (see the stack logs)';

/** Every channel code a manifest names. */
function channelsOf(scenario: Scenario): string[] {
  const m = scenario.manifest;
  return [
    ...new Set([
      ...m.inbound.map((i) => i.channel),
      ...(m.expect.outbound ?? []).map((o) => o.channel),
      ...(m.expect.extraOutbound ?? []).map((o) => o.channel),
      ...Object.keys(m.secrets ?? {}),
    ]),
  ];
}

async function observe(
  session: Session,
): Promise<{ outbound: Outbound; artifacts: ArtifactView[] }> {
  const outbound = new Map<string, Awaited<ReturnType<Session['outbound']>>>();
  for (const channel of session.outboundChannels)
    outbound.set(channel, await session.outbound(channel));
  return { outbound, artifacts: await session.artifacts() };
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
  const m = scenario.manifest;
  const result = (symptoms: string[]): ScenarioResult => ({
    name: scenario.name,
    description: m.description,
    set: scenario.set,
    critical: scenario.critical,
    passed: symptoms.length === 0,
    symptoms,
  });
  const file = (rel: string) => readFile(insideFolder(scenario.folder, rel, scenario.name));
  let expected: Buffer[];
  try {
    expected = await Promise.all((m.expect.outbound ?? []).map((o) => file(o.file)));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`Scenario ${scenario.name}: an expected outbound file cannot be read`);
  }

  let session: Session;
  try {
    session = await target.open({
      name: scenario.name,
      bundle: await file(m.bundle),
      secrets: m.secrets ?? {},
      channels: channelsOf(scenario),
    });
  } catch (error) {
    return result([`setup failed: ${safe(error)}`]);
  }
  // Ends the session for the drops: none after it, and no wait for a later drop's delay.
  const stop = new AbortController();
  try {
    const start = now();
    const firstDrop = start + (m.inbound[0]?.afterSeconds ?? 0) * 1000;
    const deadline = firstDrop + m.timeBudgetSeconds * 1000;
    let dropFailure: string | undefined;
    let dropped = false;
    const drops = (async () => {
      for (const item of m.inbound) {
        await sleepUnless(start + item.afterSeconds * 1000 - now(), stop.signal);
        // No drop into a session that has ended.
        if (stop.signal.aborted) return;
        await session.drop(item.channel, item.name ?? basename(item.file), await file(item.file));
      }
      dropped = true;
    })().catch((error: unknown) => {
      dropFailure = `dropping an inbound file failed: ${safe(error)}`;
    });

    let unmet: string[] = [];
    for (;;) {
      if (dropFailure !== undefined) return result([dropFailure]);
      let seen: Awaited<ReturnType<typeof observe>>;
      try {
        seen = await observe(session);
      } catch (error) {
        return result([`reading the stack failed: ${safe(error)}`]);
      }
      const { outbound, artifacts } = seen;
      const matched = outboundSymptoms(m, outbound, expected);
      unmet = [...matched.symptoms, ...artifactSymptoms(m, artifacts)];
      if (dropped && unmet.length === 0 && !busy(artifacts)) {
        return result(finalOutboundSymptoms(m, outbound, matched.used));
      }
      if (now() >= deadline) break;
      await sleep(Math.min(pollMs, deadline - now()));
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
    await session.close().catch(() => {});
  }
}

/** Runs scenarios with at most `concurrency` at a time; results keep the scenarios' order. */
export async function runScenarios(
  target: Target,
  scenarios: readonly Scenario[],
  concurrency = 1,
  options: RunOptions = {},
): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = new Array(scenarios.length);
  let next = 0;
  const worker = async () => {
    while (next < scenarios.length) {
      const i = next++;
      results[i] = await runScenario(target, scenarios[i] as Scenario, options);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, scenarios.length)) }, worker),
  );
  return results;
}
