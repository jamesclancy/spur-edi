// `scenario.json` format 2 (CR-037 sections 1 to 14, as approved on 2026-12-24). Every field is
// parsed and validated here; which of them this build runs is decided by the feature gate
// (features.ts). Cross-field issues carry a message that names the rule, never a value.
import { API_KEY_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER } from '@spur/channels';
import { findSecretKeys, tenantSettingsSchema } from '@spur/domain';
import { z } from 'zod';
import { secretFieldOf, TOKENS, tokensIn } from './bindings.ts';
import { MAX_ADVANCE_SECONDS } from './clock.ts';
import { parseIgnore } from './compare/ignore.ts';
import {
  ACK_STATES,
  artifactEntry,
  count,
  defaultNameRule,
  errorCode,
  errorEntry,
  extraOutboundSchema,
  glob,
  head,
  inboundSchema,
  matchSchema,
  NAME,
  outboundEntry,
  relPath,
  remoteName,
} from './schema.ts';

const id = z.string().regex(NAME);

/**
 * A format 2 match: the format 1 fields plus `id`, which takes a captured value only, so no
 * scenario holds a literal id (Q-550); the capture rule is checked in `checkMatchTokens`.
 */
const match2 = z.strictObject({ ...matchSchema.shape, id: z.string().optional() });
/** Marks an issue message the loader may print: it names a rule, never a value. */
const NAMED = { named: true } as const;
const code = z.string().min(1);

/** `{{capture:<name>}}`, the whole string (CR-037 section 7). */
export const CAPTURE_TOKEN = /^\{\{capture:([a-z0-9-]+)\}\}$/;
/** Capture tokens inside a template file's text. */
export const CAPTURE_IN_TEXT = /\{\{capture:([^}]*)\}\}/g;
/** The binding tokens of CR-037 section 5 and CR-065 section 1, and only these. */
export const BINDING_TOKENS: readonly string[] = TOKENS;

// --- expectations (CR-037 sections 8, 13, 14) -------------------------------------------------

const outbound2 = z.strictObject({
  ...outboundEntry,
  order: z.enum(['strict', 'unordered']).optional(),
  grammar: z
    .string()
    .regex(/^[^/\s]+\/[^/\s]+\/[^/\s]+$/)
    .optional(),
  http: z
    .strictObject({
      method: z.enum(['POST', 'PUT']).optional(),
      headers: z.record(z.string().min(1), glob).optional(),
    })
    .optional(),
});

const runMatch = z.strictObject({
  trigger: z.string().min(1).optional(),
  route: code.optional(),
});

const expectEntries = {
  outbound: z.array(outbound2),
  artifacts: z.array(z.strictObject({ ...artifactEntry, match: match2 })),
  acks: z.array(
    z.strictObject({ match: match2, count, ackState: z.enum([...ACK_STATES, 'none']) }),
  ),
  errors: z.array(z.strictObject({ ...errorEntry, match: match2 })),
  events: z.array(
    z.strictObject({
      match: match2,
      level: z.enum(['info', 'warn', 'error']).optional(),
      code: errorCode.optional(),
      count,
      data: z.record(z.string().min(1), glob).optional(),
    }),
  ),
  archives: z.array(
    z
      .strictObject({
        channel: code,
        name: glob,
        count,
        file: relPath.optional(),
        compare: z.enum(['byte', 'semantic']).optional(),
      })
      .refine((a) => (a.file === undefined) === (a.compare === undefined), {
        message: 'file and compare go together',
        path: ['compare'],
        params: NAMED,
      }),
  ),
  remote: z.array(
    z.strictObject({
      channel: code,
      name: glob,
      state: z.enum(['present', 'absent']),
      folder: z.string().min(1).optional(),
    }),
  ),
  runs: z.array(
    z.strictObject({
      match: runMatch,
      count,
      status: z.enum(['running', 'ok', 'error']).optional(),
    }),
  ),
  channels: z.array(
    z.strictObject({
      channel: code,
      failures: z
        .union([z.number().int().min(0), z.strictObject({ min: z.number().int().min(0) })])
        .optional(),
      lastSuccess: z.enum(['set', 'unset']).optional(),
      errorCode: errorCode.optional(),
    }),
  ),
};

/** The keys `wait.until` may hold (CR-037 section 3). */
export const WAIT_KEYS = Object.keys(expectEntries) as (keyof typeof expectEntries)[];

/** The document events of REQ-API-016, as a manifest names them (CR-093 section 2). */
export const WEBHOOK_EVENTS = ['received', 'translated', 'sent', 'acknowledged', 'failed'] as const;

/** `expect.webhooks` (CR-093 section 3): not a `wait.until` key. */
const webhookExpect = z.strictObject({
  subscription: z.string().min(1),
  match: z.strictObject({
    event: z.enum(WEBHOOK_EVENTS),
    kind: matchSchema.shape.kind,
    direction: matchSchema.shape.direction,
    filename: z.string().optional(),
    businessRef: z.string().optional(),
    messageType: z.string().optional(),
    id: z.string().optional(),
  }),
  count,
});
export type WebhookExpect = z.infer<typeof webhookExpect>;

const expect2 = z.strictObject({
  webhooks: z.array(webhookExpect).optional(),
  ...(Object.fromEntries(Object.entries(expectEntries).map(([k, v]) => [k, v.optional()])) as {
    [K in keyof typeof expectEntries]: z.ZodOptional<(typeof expectEntries)[K]>;
  }),
  extraOutbound: extraOutboundSchema.optional(),
});
export type Expect2 = z.infer<typeof expect2>;

// --- steps (CR-037 sections 3, 7 to 12) -------------------------------------------------------

const stepBase = { id: id.optional(), delaySeconds: z.number().min(0).optional() };

const AUTH_HEADERS = new Set([API_KEY_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER]);

const dropStep = z
  .strictObject({
    ...stepBase,
    do: z.literal('drop'),
    channel: code,
    file: relPath,
    name: remoteName.optional(),
    substitute: z.boolean().optional(),
    http: z
      .strictObject({
        auth: z.enum(['secret', 'none', 'wrong']).optional(),
        headers: z
          .record(z.string().min(1), z.string())
          .refine((h) => Object.keys(h).every((k) => !AUTH_HEADERS.has(k.toLowerCase())), {
            message: 'headers the runner sets for authentication cannot be given',
            params: NAMED,
          })
          .optional(),
        idempotencyKey: z.string().min(1).optional(),
        expectStatus: z.number().int().min(100).max(599).optional(),
        sameArtifactAs: id.optional(),
      })
      .optional(),
  })
  .refine(...defaultNameRule);

const waitStep = z
  .strictObject({
    ...stepBase,
    do: z.literal('wait'),
    until: z.strictObject(
      Object.fromEntries(WAIT_KEYS.map((k) => [k, expectEntries[k].optional()])) as {
        [K in keyof typeof expectEntries]: z.ZodOptional<(typeof expectEntries)[K]>;
      },
    ),
    timeoutSeconds: z.number().positive().optional(),
  })
  .refine(
    (s) => {
      const keys = Object.entries(s.until).filter(([, v]) => v !== undefined);
      const [only] = keys;
      return keys.length === 1 && (only?.[1] as unknown[] | undefined)?.length === 1;
    },
    {
      message: 'wait.until holds exactly one expectation with one entry',
      path: ['until'],
      params: NAMED,
    },
  );

const captureStep = z.strictObject({
  ...stepBase,
  do: z.literal('capture'),
  name: id,
  from: z.union([
    z.strictObject({
      outbound: z.strictObject({ channel: code, name: glob }),
      field: z.string().min(1),
    }),
    z.strictObject({
      artifact: match2,
      field: z.enum(['controlRef', 'businessRef', 'filename', 'messageType']),
    }),
    z.strictObject({ drop: id, field: z.literal('artifactId') }),
  ]),
});

export const ROLES = ['admin', 'developer', 'operator', 'viewer'] as const;
const role = z.enum(ROLES);

const ARTIFACT_ACTIONS = ['retry', 'reprocess', 'resend', 'discard'];
const actionStep = z
  .strictObject({
    ...stepBase,
    do: z.literal('action'),
    action: z.enum([
      'retry',
      'reprocess',
      'resend',
      'discard',
      'runRoute',
      'publishMapping',
      'testChannel',
    ]),
    target: z.union([
      z.strictObject({ match: match2, count }),
      z.strictObject({ route: code }),
      z.strictObject({ mapping: code }),
      z.strictObject({ channel: code }),
    ]),
    as: role.optional(),
    via: z.literal('api').optional(),
    expect: z.enum(['ok', 'test-failed', 'forbidden', 'refused', 'run-error']).optional(),
    channel: code.optional(),
    reason: z.string().min(1).optional(),
    code: errorCode.optional(),
  })
  .superRefine((s, ctx) => {
    const want = ARTIFACT_ACTIONS.includes(s.action)
      ? 'match'
      : s.action === 'runRoute'
        ? 'route'
        : s.action === 'publishMapping'
          ? 'mapping'
          : 'channel';
    if (!(want in s.target)) issue(ctx, ['target'], `the ${s.action} action needs target.${want}`);
    if (s.action === 'discard' && s.reason === undefined)
      issue(ctx, ['reason'], 'discard needs a reason');
    if (s.action !== 'discard' && s.reason !== undefined)
      issue(ctx, ['reason'], 'only discard takes a reason');
    if (s.action !== 'resend' && s.channel !== undefined)
      issue(ctx, ['channel'], 'only resend takes a channel');
    if (s.code !== undefined && s.expect !== 'test-failed' && s.expect !== 'refused')
      issue(ctx, ['code'], 'code goes with expect test-failed or refused');
    if (s.expect === 'test-failed' && s.action !== 'testChannel')
      issue(ctx, ['expect'], 'test-failed goes with testChannel');
  });

export const SCREENS = [
  'dashboard',
  'errors',
  'inbound',
  'documents',
  'outbound',
  'runs',
  'config/partners',
  'config/channels',
  'config/routes',
  'config/translations',
  'config/grammars',
  'config/code-lists',
  'config/counters',
  'admin/users',
  'admin/api-keys',
  'admin/bundles',
  'admin/audit',
] as const;

const roleName = z.strictObject({ role: z.string().min(1), name: z.string().min(1) });
const labelOnly = z.strictObject({ label: z.string().min(1) });
const journeyItem = z.union([
  z.strictObject({
    goto: z.union([
      z.strictObject({ screen: z.enum(SCREENS) }),
      z.strictObject({
        item: z.strictObject({
          type: z.enum([
            'partner',
            'channel',
            'route',
            'translation',
            'grammar',
            'mapping',
            'code-list',
          ]),
          code,
        }),
      }),
      z.strictObject({ trace: z.strictObject({ match: match2 }) }),
    ]),
  }),
  z.strictObject({ click: roleName }),
  z.strictObject({ fill: z.strictObject({ label: z.string().min(1), text: z.string() }) }),
  z.strictObject({
    select: z.strictObject({ label: z.string().min(1), option: z.string().min(1) }),
  }),
  z.strictObject({ check: labelOnly }),
  z.strictObject({ uncheck: labelOnly }),
  z.strictObject({ press: z.string().min(1) }),
  z.strictObject({ see: z.strictObject({ ...roleName.shape, count }) }),
  z.strictObject({ notSee: z.strictObject({ ...roleName.shape, count }) }),
  z.strictObject({ audit: z.strictObject({}) }),
]);

const consoleStep = z.strictObject({
  ...stepBase,
  do: z.literal('console'),
  as: role.optional(),
  input: z.enum(['pointer', 'keyboard']).optional(),
  theme: z.enum(['light', 'dark']).optional(),
  journey: z.array(journeyItem).min(1),
});

const CHANNEL_MODES = ['down', 'slow', 'cut', 'status', 'mdn', 'clear'] as const;
/** The mode fields each channel fault mode takes, required (true) or optional (false). */
const MODE_FIELDS: Record<(typeof CHANNEL_MODES)[number], Record<string, boolean>> = {
  down: {},
  slow: { latencyMs: true, bytesPerSecond: false },
  cut: { afterBytes: true },
  status: { status: true, times: false },
  // SPEC-Q-375: CR-037 section 11 names the `mdn` mode's values but not its field; `mdn` it is.
  mdn: { mdn: true },
  clear: {},
};
const faultStep = z
  .strictObject({
    ...stepBase,
    do: z.literal('fault'),
    fault: z.enum(['worker', 'channel']),
    state: z.enum(['stopped', 'running']).optional(),
    channel: code.optional(),
    mode: z.enum(CHANNEL_MODES).optional(),
    latencyMs: z.number().int().min(0).optional(),
    bytesPerSecond: z.number().int().positive().optional(),
    afterBytes: z.number().int().min(0).optional(),
    status: z.number().int().min(100).max(599).optional(),
    times: z.number().int().positive().optional(),
    mdn: z.enum(['positive', 'negative', 'failed', 'none']).optional(),
  })
  .superRefine((s, ctx) => {
    const allowed: Record<string, boolean> =
      s.fault === 'worker'
        ? { state: true }
        : { channel: true, mode: true, ...(s.mode === undefined ? {} : MODE_FIELDS[s.mode]) };
    for (const field of [
      'state',
      'channel',
      'mode',
      'latencyMs',
      'bytesPerSecond',
      'afterBytes',
      'status',
      'times',
      'mdn',
    ] as const) {
      const given = s[field] !== undefined;
      if (given && !(field in allowed)) issue(ctx, [field], `not a field of this fault`);
      if (!given && allowed[field] === true) issue(ctx, [field], `required for this fault`);
    }
  });

/** CR-093 section 4: a call of `POST /sync/{tenant}/validate` or `.../translate`. */
const syncStep = z
  .strictObject({
    ...stepBase,
    do: z.literal('sync'),
    endpoint: z.enum(['validate', 'translate']),
    file: relPath,
    grammar: z.string().min(1).optional(),
    route: code.optional(),
    as: role.optional(),
    expectStatus: z.number().int().min(100).max(599).optional(),
    expect: z
      .strictObject({
        issues: z.array(z.strictObject({ code: z.string().min(1) })).optional(),
        outputs: z
          .array(z.strictObject({ file: relPath, compare: z.enum(['byte', 'semantic']) }))
          .optional(),
      })
      .optional(),
  })
  .superRefine((s, ctx) => {
    // Q-963: validate names a grammar, translate a route.
    const want = s.endpoint === 'validate' ? 'grammar' : 'route';
    const other = s.endpoint === 'validate' ? 'route' : 'grammar';
    if (s[want] === undefined) issue(ctx, [want], `the ${s.endpoint} endpoint needs ${want}`);
    if (s[other] !== undefined) issue(ctx, [other], `the ${s.endpoint} endpoint takes no ${other}`);
    if (s.endpoint === 'validate' && s.expect?.outputs !== undefined)
      issue(ctx, ['expect', 'outputs'], 'the validate endpoint returns no outputs');
  });

/**
 * CR-093 section 5: a scripted MCP client's tool call (WP-837b, mcp.ts). `fields` keys are node
 * paths with an optional `:<key>`, as `ignore` entries name JSON values.
 */
const mcpStep = z.strictObject({
  ...stepBase,
  do: z.literal('mcp'),
  tool: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
  as: role.optional(),
  transport: z.enum(['stdio', 'http']).optional(),
  elicitation: z.enum(['accept', 'decline', 'unsupported']).optional(),
  expect: z.strictObject({
    error: z.string().min(1).optional(),
    fields: z.record(z.string().min(1), z.string()).optional(),
    noPayload: z.literal(true).optional(),
  }),
});

const clockStep = z.strictObject({
  ...stepBase,
  do: z.literal('clock'),
  // WP-314o: forward only, at most 30 days per step.
  advanceSeconds: z.number().positive().max(MAX_ADVANCE_SECONDS),
});
const housekeepingStep = z.strictObject({ ...stepBase, do: z.literal('housekeeping') });

const stepSchema = z.discriminatedUnion('do', [
  dropStep,
  waitStep,
  captureStep,
  actionStep,
  consoleStep,
  faultStep,
  clockStep,
  housekeepingStep,
  syncStep,
  mcpStep,
]);
export type Step = z.infer<typeof stepSchema>;
export type StepKind = Step['do'];

// --- the manifest -----------------------------------------------------------------------------

const prepareSchema = z.strictObject({
  folders: z.array(z.string().min(1)).optional(),
  files: z
    .array(
      z.strictObject({ file: relPath, name: remoteName, folder: z.string().min(1).optional() }),
    )
    .optional(),
});

export const manifest2Schema = z
  .strictObject({
    format: z.literal(2),
    ...head,
    inbound: inboundSchema.optional(),
    steps: z.array(stepSchema).min(1).optional(),
    expect: expect2.default({}),
    settleSeconds: z.number().min(0).optional(),
    exclusive: z.boolean().optional(),
    // WP-314g, CR-037 decision point 6: only keys the tenant settings schema defines.
    tenant: z.strictObject({ settings: tenantSettingsSchema }).optional(),
    // CR-093 section 2: subscriptions the runner creates for the scenario.
    webhooks: z
      .array(
        z.strictObject({
          name: z
            .string()
            .min(1)
            .max(100)
            .refine((n) => !/[\r\n]/.test(n), { message: 'one line', params: NAMED }),
          events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
          partnerCodes: z.array(code).min(1).optional(),
          messageTypes: z.array(code).min(1).optional(),
        }),
      )
      .min(1)
      .optional(),
    // CR-093 section 5 (WP-837b).
    tenantSettings: z.strictObject({ mcpPayloadAccess: z.boolean() }).optional(),
    channels: z
      .record(
        code,
        z.strictObject({
          settings: z.record(z.string().min(1), z.unknown()).optional(),
          prepare: prepareSchema.optional(),
        }),
      )
      .optional(),
  })
  .superRefine(crossFieldRules);
export type Manifest2 = z.infer<typeof manifest2Schema>;

function issue(ctx: z.RefinementCtx, path: PropertyKey[], message: string): void {
  ctx.addIssue({ code: 'custom', path, message, params: NAMED });
}

/** Calls `visit` on every match object inside `node`, with its path. */
function eachMatch(
  node: unknown,
  path: PropertyKey[],
  visit: (match: Record<string, unknown>, path: PropertyKey[]) => void,
): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, i) => {
      eachMatch(item, [...path, i], visit);
    });
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    // A capture's `from.artifact` is a match object too (CR-037 section 7).
    if ((key === 'match' || key === 'artifact') && value !== null && typeof value === 'object') {
      visit(value as Record<string, unknown>, [...path, key]);
    } else {
      eachMatch(value, [...path, key], visit);
    }
  }
}

/** Checks the capture tokens of every match object in `node` against the captures `known`. */
function checkMatchTokens(
  node: unknown,
  path: PropertyKey[],
  known: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  eachMatch(node, path, (match, at) => {
    for (const [key, value] of Object.entries(match)) {
      if (key === 'id' && typeof value === 'string' && !CAPTURE_TOKEN.test(value)) {
        issue(ctx, [...at, key], 'id takes a captured value only');
        continue;
      }
      if (typeof value !== 'string' || !value.includes('{{')) continue;
      const token = CAPTURE_TOKEN.exec(value);
      if (token === null) issue(ctx, [...at, key], 'unknown token');
      else if (!known.has(token[1] as string))
        issue(ctx, [...at, key], 'capture used before it is defined');
    }
  });
}

/** Checks that every `{...}` token in the strings of `node` is a CR-037 section 5 token. */
function checkBindingTokens(node: unknown, path: PropertyKey[], ctx: z.RefinementCtx): void {
  if (typeof node === 'string') {
    const tokens: string[] = node.match(/\{[^{}]*\}/g) ?? [];
    for (const token of tokens) {
      if (!BINDING_TOKENS.includes(token)) {
        issue(ctx, path, 'unknown token');
        return;
      }
    }
    const secret = tokens.find((t) => secretFieldOf(t) !== undefined);
    if (/[{}]/.test(node.replace(/\{[^{}]*\}/g, ''))) issue(ctx, path, 'unknown token');
    // CR-065 section 1 and Amendment 1: secret tokens go in `secrets` only; host keys replace a
    // whole list.
    else if (secret !== undefined) issue(ctx, path, `${secret} is allowed in secrets only`);
    else if (
      tokens.includes('{twin.hostKeys}') &&
      !(node === '{twin.hostKeys}' && path.at(-1) === 'hostKeys' && path.at(-2) === 'settings')
    )
      issue(ctx, path, '{twin.hostKeys} must be the whole value of hostKeys');
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node))
    checkBindingTokens(value, [...path, Array.isArray(node) ? Number(key) : key], ctx);
}

/** True when the only `{...}` token in `value` is `{scenario}`, and no brace stands alone. */
function onlyScenarioToken(value: string): boolean {
  if (!(value.match(/\{[^{}]*\}/g) ?? []).every((t) => t === '{scenario}')) return false;
  return !/[{}]/.test(value.replace(/\{[^{}]*\}/g, ''));
}

const REMOTE_FOLDER_RULE =
  'a remote folder needs a {scenario} segment and no ., .. or empty segment or backslash';
const PREPARED_FOLDER_RULE =
  'a prepared folder needs a {scenario} segment and no ., .. or empty segment or backslash';

/**
 * A prepared folder is the scenario's own (review of #286): a path with a segment that holds
 * `{scenario}`, so it names no folder of another scenario, the bundle or the host, and with no
 * `.`, `..` or empty segment or backslash, so it cannot step out of it. A leading `/` and a final
 * `/` (an `s3` prefix) are allowed.
 */
// SPEC-Q-521: CR-037 section 5 gives prepared folders as absolute paths, so they stay allowed.
export function isScenarioFolder(folder: string, scenario = '{scenario}'): boolean {
  if (folder.includes('\\') || folder.includes('\0')) return false;
  const segments = folder.replace(/^\//, '').replace(/\/$/, '').split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  return segments.some((s) => s.includes(scenario));
}

/**
 * The part of a prepared folder up to its first segment that holds `scenario`: the folder the
 * runner makes first, and removes last (review of #288). Call after `isScenarioFolder`.
 */
export function scenarioRoot(folder: string, scenario: string): string {
  const segments = folder.split('/');
  const at = segments.findIndex((s) => s.includes(scenario));
  return segments.slice(0, at + 1).join('/');
}

const SECRETS_RULE =
  'a secrets value may be exactly {twin.password}, {twin.user} as username, or {twin.accessKeyId} or {twin.secretAccessKey} as the field of the same name, and nothing else';

/** Every string in `node`, with its path. */
function eachString(
  node: unknown,
  path: PropertyKey[],
  visit: (s: string, at: PropertyKey[]) => void,
) {
  if (typeof node === 'string') visit(node, path);
  else if (node !== null && typeof node === 'object')
    for (const [key, value] of Object.entries(node))
      eachString(value, [...path, Array.isArray(node) ? Number(key) : key], visit);
}

/**
 * WP-837b: an `mcp` step's captures are defined by earlier steps, and its `fields` keys are result
 * field paths.
 */
function mcpRules(
  step: Extract<Step, { do: 'mcp' }>,
  at: PropertyKey[],
  known: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  const tokens = (value: string, path: PropertyKey[]) => {
    for (const [, name] of value.matchAll(CAPTURE_IN_TEXT)) {
      if (!known.has(name as string)) {
        issue(ctx, path, 'capture used before it is defined');
        return;
      }
    }
  };
  eachString(step.arguments, [...at, 'arguments'], tokens);
  for (const [path, value] of Object.entries(step.expect.fields ?? {})) {
    tokens(value, [...at, 'expect', 'fields', path]);
    try {
      parseIgnore(path);
    } catch {
      issue(ctx, [...at, 'expect', 'fields', path], 'not a result field path');
    }
  }
}

function crossFieldRules(m: Omit<Manifest2, never>, ctx: z.RefinementCtx): void {
  if (m.inbound !== undefined && m.steps !== undefined)
    issue(ctx, ['steps'], 'give inbound or steps, not both');
  if (m.inbound === undefined && m.steps === undefined)
    issue(ctx, ['steps'], 'give inbound or steps');

  const ids = new Map<string, Step['do']>();
  const captures = new Set<string>();
  (m.steps ?? []).forEach((step, i) => {
    const at = ['steps', i];
    checkMatchTokens(step, at, captures, ctx);
    if (step.do === 'drop' && step.http?.sameArtifactAs !== undefined) {
      if (ids.get(step.http.sameArtifactAs) !== 'drop')
        issue(ctx, [...at, 'http', 'sameArtifactAs'], 'names no earlier drop step');
    }
    if (step.do === 'capture') {
      if ('drop' in step.from && ids.get(step.from.drop) !== 'drop')
        issue(ctx, [...at, 'from', 'drop'], 'names no earlier drop step');
      if (captures.has(step.name)) issue(ctx, [...at, 'name'], 'duplicate capture name');
      captures.add(step.name);
    }
    if (step.do === 'mcp') mcpRules(step, at, captures, ctx);
    if (step.id !== undefined) {
      if (ids.has(step.id)) issue(ctx, [...at, 'id'], 'duplicate step id');
      else ids.set(step.id, step.do);
    }
  });
  checkMatchTokens(m.expect, ['expect'], captures, ctx);
  // CR-093: webhook names are unique, and every expectation names one; set E needs format 2.
  const hooks = new Set<string>();
  (m.webhooks ?? []).forEach((w, i) => {
    if (hooks.has(w.name)) issue(ctx, ['webhooks', i, 'name'], 'duplicate webhook name');
    hooks.add(w.name);
  });
  (m.expect.webhooks ?? []).forEach((e, i) => {
    if (!hooks.has(e.subscription))
      issue(ctx, ['expect', 'webhooks', i, 'subscription'], 'names no webhook of the manifest');
  });
  // WP-314h: a remote folder is the scenario's own (a bound or prepared folder): `{scenario}` is
  // its only token, and it follows the prepared folder rule.
  const folders: [unknown, PropertyKey[]][] = [
    [m.expect.remote, ['expect', 'remote']],
    ...(m.steps ?? []).map((s, i): [unknown, PropertyKey[]] => [
      s.do === 'wait' ? s.until.remote : undefined,
      ['steps', i, 'until', 'remote'],
    ]),
  ];
  for (const [entries, at] of folders) {
    (Array.isArray(entries) ? (entries as { folder?: string }[]) : []).forEach((r, j) => {
      if (r.folder === undefined) return;
      if (!onlyScenarioToken(r.folder)) issue(ctx, [...at, j, 'folder'], 'unknown token');
      // Review of #296: the scenario's own folder only, by the prepared folder rule (SPEC-Q-521).
      else if (!isScenarioFolder(r.folder)) issue(ctx, [...at, j, 'folder'], REMOTE_FOLDER_RULE);
    });
  }
  // CR-065 section 1: a secret may be exactly `{twin.password}`, a literal, and nothing between.
  for (const [channel, fields] of Object.entries(m.secrets ?? {})) {
    let misplaced = false;
    for (const [field, value] of Object.entries(fields)) {
      if (!TOKENS.some((t) => value.includes(t))) continue;
      // Q-891: mail user names are secret fields, so `{twin.user}` is allowed as `username`.
      // CR-065 Amendment 1: the s3 keys, each in the field of its own name.
      if (
        value === '{twin.password}' ||
        (field === 'username' && value === '{twin.user}') ||
        (field === 'accessKeyId' && value === '{twin.accessKeyId}') ||
        (field === 'secretAccessKey' && value === '{twin.secretAccessKey}')
      )
        continue;
      issue(ctx, ['secrets', channel, field], SECRETS_RULE);
      misplaced = true;
    }
    // CR-065 Amendment 1: the s3 adapter refuses half a pair (CONFIG_INVALID).
    const keys = ['{twin.accessKeyId}', '{twin.secretAccessKey}'].filter((t) =>
      Object.values(fields).includes(t),
    );
    if (!misplaced && keys.length === 1)
      issue(
        ctx,
        ['secrets', channel],
        'an s3 channel that uses {twin.accessKeyId} or {twin.secretAccessKey} uses both',
      );
  }
  for (const [channel, binding] of Object.entries(m.channels ?? {})) {
    const at = ['channels', channel];
    checkBindingTokens(binding, at, ctx);
    // REQ-DB-006: secrets stay in `secrets`; a binding never carries one.
    for (const path of findSecretKeys(binding.settings ?? {}))
      issue(ctx, [...at, 'settings', ...path], 'secret-named key; secrets go in secrets');
    (binding.prepare?.folders ?? []).forEach((folder, i) => {
      if (!isScenarioFolder(folder))
        issue(ctx, [...at, 'prepare', 'folders', i], PREPARED_FOLDER_RULE);
      // Review of #288: a `{twin.*}` value comes from the bundle and could hold `..`.
      if ([...tokensIn(folder)].some((t) => t !== '{scenario}'))
        issue(ctx, [...at, 'prepare', 'folders', i], 'only {scenario} may be used in prepare');
    });
    const folders = new Set(binding.prepare?.folders ?? []);
    (binding.prepare?.files ?? []).forEach((f, i) => {
      if (f.folder !== undefined && !folders.has(f.folder))
        issue(ctx, [...at, 'prepare', 'files', i, 'folder'], 'names no prepared folder');
    });
  }
}
