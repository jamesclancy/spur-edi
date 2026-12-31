// The step engine of format 2 (CR-037 sections 3 and 7): runs `steps` in order, each after its
// `delaySeconds`, inside the time budget from the start of the first step. This build runs
// `drop` (with the `http` options of section 8), `wait`, `capture`, `action` (actions.ts),
// `console` (console/), `fault` (WP-314n), `clock` and `housekeeping` (section 12, WP-314o), and
// `sync` (CR-093 section 4, WP-837) and `mcp` (section 5, WP-837b);
// the feature gate keeps scenarios with other kinds from starting.
// Symptoms name the step number, its kind, channels and match fields, never a file's content or
// a captured value (section 17 reporting rule).
import { basename } from 'node:path';
import { actionStep } from './actions.ts';
import {
  artifactSymptoms,
  describeMatch,
  globToRegExp,
  matches,
  outboundSymptoms,
  type Resolve,
} from './checks.ts';
import { parseEdi, sniffEdi } from './compare/edi.ts';
import type { GrammarBook } from './compare/grammars.ts';
import { parseIgnore, picks } from './compare/ignore.ts';
import type { ConsoleScenario } from './console/index.ts';
import { availableOnAws } from './faults.ts';
import { CAPTURE_IN_TEXT, CAPTURE_TOKEN, type Step } from './format2.ts';
import type { Match } from './manifest.ts';
import { type McpKeys, mcpStep } from './mcp.ts';
import { needsEvents, observationSymptoms } from './observations.ts';
import { syncStep } from './sync.ts';
import { type DropAnswer, type Session, SetupError } from './target.ts';

/** A failed step: its number (1-based) and the symptom for the report. */
export interface StepFailure {
  step: number;
  symptom: string;
}

export interface StepEnv {
  session: Session;
  /** Reads a file of the scenario folder. */
  file(rel: string): Promise<Uint8Array>;
  /** Milliseconds, from the run clock. */
  now(): number;
  sleep(ms: number): Promise<void>;
  pollMs: number;
  /** When the time budget ends, on the `now` scale. */
  deadline: number;
  /**
   * WP-608j: bounds a wait step's reads to the deadline plus one request bound; a read that would
   * end later fails with `TIMEOUT`. Absent: reads are bounded by their own request bounds only.
   */
  bound?<T>(work: Promise<T>): Promise<T>;
  /** WP-608j: the session's close signal; no step starts once it has aborted. */
  signal?: AbortSignal;
  /** Captured values by name; filled by capture steps. Never printed. */
  captures: Map<string, string>;
  /** The grammars `expect.outbound` entries name (CR-037 section 14). */
  grammars?: GrammarBook;
  /** The scenario's console, for `console` steps (WP-314m); absent when the run has none. */
  console?: ConsoleScenario;
  /**
   * The target's kind: `clock` and `housekeeping` steps, and faults other than status faults on
   * `http-out`, are local only (CR-037 decision point 5, CR-065 section 2).
   */
  target?: 'local' | 'aws' | undefined;
  /** The scenario's keys for `mcp` steps (WP-837b); without them an `mcp` step fails. */
  mcpKeys?: McpKeys;
}

/** Never equal to an artifact field: what a capture token stands for before its capture ran. */
const UNRESOLVED = '\u0000(capture has not run)';

/** Replaces the capture tokens of a match by their captured values (CR-037 section 7). */
export function resolver(captures: ReadonlyMap<string, string>): Resolve {
  return (match) => {
    const out: Record<string, string | undefined> = { ...match };
    for (const [key, value] of Object.entries(match)) {
      const token = typeof value === 'string' ? CAPTURE_TOKEN.exec(value) : null;
      if (token !== null) out[key] = captures.get(token[1] as string) ?? UNRESOLVED;
    }
    return out as Match;
  };
}

/** A safe description of a failure: SetupError messages only, never another error's text. */
export const safe = (error: unknown): string =>
  error instanceof SetupError ? error.message : 'unexpected error (see the stack logs)';

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

/**
 * Replaces every `{{capture:<name>}}` in a template's bytes, read as UTF-8 (CR-037 section 7).
 * Returns the symptom when the file is not UTF-8 or a capture has not run.
 */
export function substitute(
  bytes: Uint8Array,
  captures: ReadonlyMap<string, string>,
): { bytes: Uint8Array } | { symptom: string } {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { symptom: 'the file is not valid UTF-8 and cannot be substituted' };
  }
  let missing: string | undefined;
  const replaced = text.replace(CAPTURE_IN_TEXT, (token, name: string) => {
    const value = captures.get(name);
    if (value === undefined) missing ??= name;
    return value ?? token;
  });
  if (missing !== undefined) return { symptom: `capture ${missing} has not run` };
  return { bytes: Buffer.from(replaced, 'utf8') };
}

/** A JSON value with numbers as their source text. */
function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' ? { number: context?.source ?? String(value) } : value,
    );
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function scalar(v: unknown): string | undefined {
  if (typeof v === 'string') return v === '' ? undefined : v;
  if (isObject(v) && typeof v.number === 'string' && Object.keys(v).length === 1) return v.number;
  return undefined;
}

/**
 * The value at a field address in an outbound file (CR-037 section 7): `ISA:13` or `UNB:5.1` in
 * an X12 or EDIFACT file (segment, then element and component, 1-based), or a JSON key path. The
 * address must name exactly one value; anything else is undefined.
 */
export function fieldValue(bytes: Uint8Array, address: string): string | undefined {
  const rule = parseIgnore(address);
  const text = Buffer.from(bytes).toString('utf8');
  if (sniffEdi(text) !== undefined) {
    const last = rule.steps.at(-1);
    const edi = parseEdi(text);
    if (edi === undefined || last === undefined || rule.field === undefined) return undefined;
    const all = edi.segments.filter((s) => s.tag === last.name);
    const hits = all.filter((_, i) => picks(last.index, i, all.length));
    if (hits.length !== 1) return undefined;
    const [element = 0, component] = rule.field.split('.').map(Number);
    const components = hits[0]?.elements[element - 1] ?? [];
    if (component === undefined) return components.length === 1 ? scalar(components[0]) : undefined;
    return scalar(components[component - 1]);
  }
  let node = parseJsonText(text);
  for (const step of rule.steps) {
    if (!isObject(node) || !Object.hasOwn(node, step.name)) return undefined;
    node = node[step.name];
    if (Array.isArray(node)) {
      const items: unknown[] = node;
      const hits = items.filter((_, i) => picks(step.index, i, items.length));
      if (hits.length !== 1) return undefined;
      node = hits[0];
    } else if (step.index !== undefined && step.index !== 1 && step.index !== 'last') {
      return undefined;
    }
  }
  if (rule.field !== undefined) {
    if (!isObject(node) || !Object.hasOwn(node, rule.field)) return undefined;
    node = node[rule.field];
  }
  return scalar(node);
}

type StepOf<K extends Step['do']> = Extract<Step, { do: K }>;

/** Why the wait's one expectation does not hold now; empty when it holds. */
async function unmetOf(env: StepEnv, step: StepOf<'wait'>): Promise<string[]> {
  const until = step.until;
  const resolve = resolver(env.captures);
  if (until.outbound !== undefined) {
    const outbound = new Map<string, Awaited<ReturnType<Session['outbound']>>>();
    const expected: Uint8Array[] = [];
    for (const entry of until.outbound) {
      outbound.set(entry.channel, await env.session.outbound(entry.channel));
      expected.push(await env.file(entry.file));
    }
    return outboundSymptoms(
      { expect: { outbound: until.outbound } },
      outbound,
      expected,
      env.grammars,
    ).symptoms;
  }
  const artifacts = await env.session.artifacts(needsEvents(until) ? { events: true } : undefined);
  return [
    ...artifactSymptoms({ expect: until }, artifacts, resolve),
    // WP-314h: `wait.until` accepts each observation (CR-037 section 3).
    ...(await observationSymptoms(
      {
        session: env.session,
        file: env.file,
        resolve,
        ...(env.grammars ? { grammars: env.grammars } : {}),
      },
      until,
      artifacts,
    )),
  ];
}

/** The answers of the drop steps so far, by step id (CR-037 sections 7 and 8). Never printed. */
type Answers = Map<string, DropAnswer>;

/** The `http-in` status a drop must get when its step names none (CR-037 section 8). */
const DEFAULT_STATUS = 202;

async function drop(
  env: StepEnv,
  step: StepOf<'drop'>,
  answers: Answers,
): Promise<string | undefined> {
  let bytes = await env.file(step.file);
  if (step.substitute === true) {
    const done = substitute(bytes, env.captures);
    if ('symptom' in done) return done.symptom;
    bytes = done.bytes;
  }
  const http = step.http;
  const name = step.name ?? basename(step.file);
  let answer: DropAnswer | undefined;
  try {
    if (env.session.dropAnswered !== undefined) {
      answer = await env.session.dropAnswered(
        step.channel,
        name,
        bytes,
        http === undefined
          ? undefined
          : { auth: http.auth, headers: http.headers, idempotencyKey: http.idempotencyKey },
      );
    } else if (http !== undefined) {
      return 'http drops are not available on this target';
    } else {
      await env.session.drop(step.channel, name, bytes);
    }
  } catch (error) {
    return `dropping the file failed: ${safe(error)}`;
  }
  if (step.id !== undefined && answer !== undefined) answers.set(step.id, answer);
  if (http === undefined) return undefined;
  if (answer === undefined) return 'http applies to http-in channels only';
  // Statuses only: never a header, a key, a signature, the body or the artifact id (AC6).
  const want = http.expectStatus ?? DEFAULT_STATUS;
  if (answer.status !== want) return `http-in answered ${answer.status}, expected ${want}`;
  if (http.sameArtifactAs !== undefined) {
    const first = answers.get(http.sameArtifactAs)?.artifactId;
    if (first === undefined) return `drop step ${http.sameArtifactAs} has no artifactId`;
    if (answer.artifactId !== first) {
      return `the answer's artifactId differs from that of drop step ${http.sameArtifactAs}`;
    }
  }
  return undefined;
}

/** A symptom given as is, without the `step <n> (<do>):` prefix. */
type Outcome = string | { exact: string } | undefined;

async function wait(env: StepEnv, step: StepOf<'wait'>, n: number): Promise<Outcome> {
  const begun = env.now();
  // The time budget bounds every wait: a timeoutSeconds past it ends at the budget (CR-037 section 3).
  const end =
    step.timeoutSeconds === undefined
      ? env.deadline
      : Math.min(begun + step.timeoutSeconds * 1000, env.deadline);
  for (;;) {
    let unmet: string[];
    try {
      unmet = await (env.bound?.(unmetOf(env, step)) ?? unmetOf(env, step));
    } catch (error) {
      return `reading the stack failed: ${safe(error)}`;
    }
    if (unmet.length === 0) return undefined;
    if (env.now() >= end) {
      // CR-037 section 3 gives this symptom without the step kind.
      return { exact: `step ${n}: wait did not hold within ${seconds(end - begun)} s` };
    }
    await env.sleep(Math.min(env.pollMs, end - env.now()));
  }
}

async function capture(
  env: StepEnv,
  step: StepOf<'capture'>,
  answers: Answers,
): Promise<string | undefined> {
  const from = step.from;
  let value: string | undefined;
  try {
    if ('outbound' in from) {
      const name = globToRegExp(from.outbound.name);
      const files = (await env.session.outbound(from.outbound.channel)).filter((f) =>
        name.test(f.name),
      );
      if (files.length !== 1) {
        return `${files.length} outbound files on channel ${from.outbound.channel} match, expected 1`;
      }
      value = fieldValue((files[0] as { bytes: Uint8Array }).bytes, from.field);
      if (value === undefined) return `the outbound file has no value at the field address`;
    } else if ('artifact' in from) {
      const match = resolver(env.captures)(from.artifact);
      const found = (await env.session.artifacts()).filter((a) => matches(a, match));
      if (found.length !== 1) {
        return `${found.length} artifacts match ${describeMatch(from.artifact)}, expected 1`;
      }
      value = found[0]?.[from.field];
      if (value === undefined || value === '') return `the artifact has no ${from.field}`;
    } else {
      // The artifact id an earlier http-in drop was answered with (CR-037 section 7).
      value = answers.get(from.drop)?.artifactId;
      if (value === undefined) return `drop step ${from.drop} was answered with no artifactId`;
    }
  } catch (error) {
    return `reading the stack failed: ${safe(error)}`;
  }
  env.captures.set(step.name, value);
  return undefined;
}

/** Starts or clears a fault in the scenario's own stack (CR-037 section 11, WP-314n). */
async function fault(env: StepEnv, step: StepOf<'fault'>): Promise<string | undefined> {
  // CR-065 section 2: on staging, status faults on the HTTP twin only (the session checks the
  // channel's type); every other fault stays local (CR-037 decision point 5).
  if (env.target === 'aws' && !availableOnAws(step)) return 'not available on target aws';
  if (env.session.fault === undefined) return 'faults are not available on this target';
  try {
    await env.session.fault(step);
  } catch (error) {
    return safe(error);
  }
  return undefined;
}

/**
 * Moves the scenario's clock, or runs its housekeeping pass now, on its own stack (CR-037
 * section 12, WP-314o). Local target only (decision point 5).
 */
async function clockStep(
  env: StepEnv,
  step: StepOf<'clock'> | StepOf<'housekeeping'>,
): Promise<string | undefined> {
  if (env.target === 'aws') return 'not available on target aws';
  const session = env.session;
  try {
    if (step.do === 'clock') {
      if (session.advanceClock === undefined) return 'clock steps are not available on this target';
      await session.advanceClock(step.advanceSeconds);
    } else {
      if (session.housekeeping === undefined) return 'housekeeping is not available on this target';
      await session.housekeeping();
    }
  } catch (error) {
    return safe(error);
  }
  return undefined;
}

/**
 * Runs the steps in order. The first failure ends the run of steps and is returned; later steps
 * do not run (CR-037 section 3).
 */
export async function runSteps(
  env: StepEnv,
  steps: readonly Step[],
): Promise<StepFailure | undefined> {
  const answers: Answers = new Map();
  for (const [i, step] of steps.entries()) {
    const n = i + 1;
    const fail = (symptom: string): StepFailure => ({
      step: n,
      symptom: `step ${n} (${step.do}): ${symptom}`,
    });
    const delay = (step.delaySeconds ?? 0) * 1000;
    if (delay > 0) {
      if (env.now() + delay > env.deadline) {
        await env.sleep(env.deadline - env.now());
        return fail('the time budget passed before the step started');
      }
      await env.sleep(delay);
    }
    if (env.signal?.aborted === true) return fail('the scenario session closed (SESSION_CLOSED)');
    let outcome: Outcome;
    if (step.do === 'drop') outcome = await drop(env, step, answers);
    else if (step.do === 'wait') outcome = await wait(env, step, n);
    else if (step.do === 'capture') outcome = await capture(env, step, answers);
    else if (step.do === 'action')
      outcome = await actionStep({ ...env, resolve: resolver(env.captures) }, step);
    else if (step.do === 'console')
      outcome =
        env.console === undefined
          ? 'the console is not available on this target'
          : await env.console.journey(step, { ...env, resolve: resolver(env.captures) });
    else if (step.do === 'fault') outcome = await fault(env, step);
    else if (step.do === 'clock' || step.do === 'housekeeping')
      outcome = await clockStep(env, step);
    // WP-837 (CR-093 section 4) and WP-837b (section 5).
    else if (step.do === 'sync') outcome = await syncStep(env, step);
    else if (step.do === 'mcp')
      outcome =
        env.mcpKeys === undefined
          ? `tool ${step.tool}: mcp steps are not available on this target`
          : await mcpStep({ ...env, keys: env.mcpKeys }, step);
    // Every kind is handled above, so `step` is `never` here; the feature gate stops scenarios
    // with other step kinds before they start, and this line guards a kind added later.
    else outcome = `step ${(step as { do: string }).do} is not supported by this runner yet`;
    if (typeof outcome === 'string') return fail(outcome);
    if (outcome !== undefined) return { step: n, symptom: outcome.exact };
  }
  return undefined;
}
