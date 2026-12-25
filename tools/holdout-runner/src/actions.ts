// `action` steps (CR-037 section 9): an operator action through the section 13 mutations, as a
// member of the scenario's tenant with a section 15 role, and the check of its outcome. Symptoms
// name the step's action, role and outcome, and error codes; never an id, key, reason or message
// (section 17 reporting rule, WP-314l AC7).
import { z } from 'zod';
import { describeMatch, matches } from './checks.ts';
import type { Step } from './format2.ts';
import { type GraphqlAnswer, type Role, type Session, SetupError } from './target.ts';

export type ActionStep = Extract<Step, { do: 'action' }>;
type ActionName = ActionStep['action'];
type Expected = NonNullable<ActionStep['expect']>;

/** What the runner needs to act; a subset of the step environment (steps.ts). */
export interface ActionEnv {
  session: Session;
  now(): number;
  sleep(ms: number): Promise<void>;
  pollMs: number;
  /** When the time budget ends: a run must finish by then. */
  deadline: number;
  /** Replaces the capture tokens of a match (CR-037 section 7). */
  resolve(match: ArtifactMatch): ArtifactMatch;
}

type ArtifactMatch = Extract<ActionStep['target'], { match: unknown }>['match'];

/** What the API did with the action. */
export type ActionOutcome =
  | { kind: 'ok' }
  | { kind: 'forbidden' }
  | { kind: 'refused'; codes: string[] }
  | { kind: 'failed'; codes: string[] }
  | { kind: 'run-error' }
  | { kind: 'test-failed'; code?: string | undefined }
  | { kind: 'unfinished'; seconds: number };

const userErrors = z.array(z.object({ code: z.string() }));
const run = z.object({ id: z.string(), status: z.string() });
const runPayload = z.object({ run: run.nullish(), errors: userErrors });

const RUN_FIELDS = 'run { id status } errors { code }';

/** The section 13 mutation of each action, and the shape of its payload. */
const MUTATIONS: Record<
  ActionName,
  { field: string; query: string; payload: z.ZodType<Record<string, unknown>> }
> = {
  retry: {
    field: 'retryArtifacts',
    query: `mutation HoldoutRetry($ids: [ID!]!) { retryArtifacts(ids: $ids) { ${RUN_FIELDS} } }`,
    payload: runPayload,
  },
  reprocess: {
    field: 'reprocessArtifacts',
    query: `mutation HoldoutReprocess($ids: [ID!]!) {
      reprocessArtifacts(ids: $ids) { ${RUN_FIELDS} }
    }`,
    payload: runPayload,
  },
  resend: {
    field: 'resendArtifacts',
    query: `mutation HoldoutResend($ids: [ID!]!, $channelId: ID) {
      resendArtifacts(ids: $ids, channelId: $channelId) { ${RUN_FIELDS} }
    }`,
    payload: runPayload,
  },
  discard: {
    field: 'discardArtifacts',
    query: `mutation HoldoutDiscard($ids: [ID!]!, $reason: String!) {
      discardArtifacts(ids: $ids, reason: $reason) { affected errors { code } }
    }`,
    payload: z.object({ affected: z.number(), errors: userErrors }),
  },
  runRoute: {
    field: 'runRoute',
    query: `mutation HoldoutRunRoute($id: ID!) { runRoute(routeId: $id) { ${RUN_FIELDS} } }`,
    payload: runPayload,
  },
  publishMapping: {
    field: 'publishMapping',
    query: `mutation HoldoutPublish($id: ID!) {
      publishMapping(mappingId: $id) { mapping { id } errors { code } }
    }`,
    payload: z.object({ errors: userErrors }),
  },
  testChannel: {
    field: 'testChannel',
    query: `mutation HoldoutTestChannel($id: ID!) { testChannel(id: $id) { ok errorCode } }`,
    payload: z.object({ ok: z.boolean(), errorCode: z.string().nullish() }),
  },
};

/** The configuration lists the runner reads to find a route, mapping or channel by code. */
const LISTS = {
  route: { query: 'query HoldoutRoutes { routes { id code } }', field: 'routes' },
  mapping: { query: 'query HoldoutMappings { mappings { id code } }', field: 'mappings' },
  channel: { query: 'query HoldoutChannelIds { channels { id code } }', field: 'channels' },
} as const;
const listSchema = z.array(z.object({ id: z.string(), code: z.string() }));

/** One GraphQL operation as a role of the scenario's tenant. */
type Call = (
  role: Role,
  query: string,
  variables: Record<string, unknown>,
) => Promise<GraphqlAnswer>;

/** A failure of the step itself, with the symptom to report. */
class ActionFailure extends Error {}

const codesOf = (codes: readonly string[]): string => [...new Set(codes)].join(', ');

/** Finds a route, mapping or channel of the scenario's configuration by code, as the admin. */
async function idOf(call: Call, type: keyof typeof LISTS, code: string): Promise<string> {
  const { query, field } = LISTS[type];
  const answer = await call('admin', query, {});
  const rows = listSchema.safeParse((answer.data as Record<string, unknown> | undefined)?.[field]);
  if (answer.errors.length > 0 || !rows.success) {
    throw new ActionFailure(`reading the ${type}s failed (${codesOf(answer.errors) || 'no data'})`);
  }
  const found = rows.data.find((r) => r.code === code);
  if (found === undefined) throw new ActionFailure(`the configuration has no ${type} ${code}`);
  return found.id;
}

/** The variables of the step's mutation: the target's ids, and the action's own fields. */
async function variablesOf(
  env: ActionEnv,
  call: Call,
  step: ActionStep,
): Promise<Record<string, unknown>> {
  const { target } = step;
  if ('match' in target) {
    const match = env.resolve(target.match);
    const found = (await env.session.artifacts()).filter((a) => matches(a, match));
    const what = `artifacts matching ${describeMatch(target.match)}`;
    if (target.count === undefined ? found.length === 0 : found.length !== target.count) {
      const want = target.count === undefined ? 'at least 1' : String(target.count);
      throw new ActionFailure(`${found.length} ${what}, expected ${want}`);
    }
    if (found.length === 0) throw new ActionFailure(`no ${what} to act on`);
    const ids = found.map((a) => a.id);
    if (ids.some((id) => id === undefined)) {
      throw new ActionFailure('the target cannot read artifact ids');
    }
    const vars: Record<string, unknown> = { ids };
    if (step.action === 'discard') vars.reason = step.reason;
    if (step.action === 'resend' && step.channel !== undefined) {
      vars.channelId = await idOf(call, 'channel', step.channel);
    }
    return vars;
  }
  if ('route' in target) return { id: await idOf(call, 'route', target.route) };
  if ('mapping' in target) return { id: await idOf(call, 'mapping', target.mapping) };
  return { id: await idOf(call, 'channel', target.channel) };
}

/** Polls a run until it is no longer running, or the time budget ends. */
async function finished(
  env: ActionEnv,
  call: Call,
  first: z.infer<typeof run>,
): Promise<ActionOutcome> {
  const begun = env.now();
  let status = first.status;
  for (;;) {
    if (status === 'OK') return { kind: 'ok' };
    if (status === 'ERROR') return { kind: 'run-error' };
    if (env.now() >= env.deadline) {
      return { kind: 'unfinished', seconds: Math.round((env.now() - begun) / 100) / 10 };
    }
    await env.sleep(Math.max(0, Math.min(env.pollMs, env.deadline - env.now())));
    const answer = await call(
      'admin',
      'query HoldoutActionRun($id: ID!) { run(id: $id) { id status } }',
      { id: first.id },
    );
    const polled = run
      .nullish()
      .safeParse((answer.data as Record<string, unknown> | undefined)?.run);
    if (answer.errors.length > 0 || !polled.success || polled.data == null) {
      throw new ActionFailure(`reading the run failed (${codesOf(answer.errors) || 'no data'})`);
    }
    status = polled.data.status;
  }
}

/** Calls the step's mutation as its role and reads what happened (CR-037 section 9). */
export async function performAction(env: ActionEnv, step: ActionStep): Promise<ActionOutcome> {
  const graphql = env.session.graphql;
  if (graphql === undefined) throw new ActionFailure('the target cannot act through the API');
  const call: Call = (role, query, variables) => graphql.call(env.session, role, query, variables);
  const vars = await variablesOf(env, call, step);
  const mutation = MUTATIONS[step.action];
  const answer = await call(step.as ?? 'admin', mutation.query, vars);
  // REQ-API-004: a role below the action's minimum is a top-level FORBIDDEN (section 15).
  if (answer.errors.includes('FORBIDDEN')) return { kind: 'forbidden' };
  if (answer.errors.length > 0) return { kind: 'failed', codes: answer.errors };
  const parsed = mutation.payload.safeParse(
    (answer.data as Record<string, unknown> | undefined)?.[mutation.field],
  );
  if (!parsed.success) throw new ActionFailure(`${mutation.field} returned an unexpected shape`);
  const payload = parsed.data;
  if (step.action === 'testChannel') {
    const result = payload as { ok: boolean; errorCode?: string | null };
    return result.ok
      ? { kind: 'ok' }
      : { kind: 'test-failed', code: result.errorCode ?? undefined };
  }
  const errors = (payload.errors as { code: string }[]).map((e) => e.code);
  // SPEC-Q-525: a FORBIDDEN user error (publishMapping's override rule) is a refusal with FORBIDDEN.
  if (errors.includes('FORBIDDEN')) return { kind: 'forbidden' };
  if (errors.length > 0) return { kind: 'refused', codes: errors };
  const started = (payload as { run?: z.infer<typeof run> | null }).run;
  if (started == null) {
    if ('run' in payload) throw new ActionFailure(`${mutation.field} returned no run`);
    return { kind: 'ok' };
  }
  return finished(env, call, started);
}

/** The outcome, for a symptom: codes only. */
function describe(outcome: ActionOutcome): string {
  switch (outcome.kind) {
    case 'ok':
      return 'it succeeded';
    case 'forbidden':
      return 'it was refused with FORBIDDEN';
    case 'refused':
      return `it was refused (${codesOf(outcome.codes)})`;
    case 'failed':
      return `the API failed (${codesOf(outcome.codes)})`;
    case 'run-error':
      return 'its run ended error';
    case 'test-failed':
      return `the test failed${outcome.code === undefined ? '' : ` (${outcome.code})`}`;
    case 'unfinished':
      return `its run did not finish within ${outcome.seconds} s`;
  }
}

/** Whether the outcome is the one the step expects. */
function holds(step: ActionStep, expected: Expected, outcome: ActionOutcome): boolean {
  if (outcome.kind !== expected) return false;
  if (outcome.kind === 'refused' && step.code !== undefined)
    return outcome.codes.includes(step.code);
  if (outcome.kind === 'test-failed' && step.code !== undefined) return outcome.code === step.code;
  return true;
}

/** Runs one `action` step; returns the symptom when it fails, without the step prefix. */
export async function actionStep(env: ActionEnv, step: ActionStep): Promise<string | undefined> {
  const role = step.as ?? 'admin';
  const expected: Expected = step.expect ?? 'ok';
  const head = `${step.action} as ${role}`;
  if (
    expected === 'run-error' &&
    ['discard', 'publishMapping', 'testChannel'].includes(step.action)
  ) {
    return `${head}: expected run-error, but ${step.action} starts no run`;
  }
  let outcome: ActionOutcome;
  try {
    outcome = await performAction(env, step);
  } catch (error) {
    if (error instanceof ActionFailure) return `${head}: ${error.message}`;
    // A SetupError names the operation and codes only; anything else is not printed.
    const safe =
      error instanceof SetupError ? error.message : 'unexpected error (see the stack logs)';
    return `${head}: ${safe}`;
  }
  if (holds(step, expected, outcome)) return undefined;
  const want =
    step.code !== undefined && (expected === 'refused' || expected === 'test-failed')
      ? `${expected} with ${step.code}`
      : expected;
  return `${head}: ${describe(outcome)}, expected ${want}`;
}
