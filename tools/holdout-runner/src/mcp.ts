// The `mcp` step of set E (CR-093 section 5, WP-837b): the runner as a scripted MCP client, with
// no assistant. Each step starts the stdio MCP server with a key of its role made for the scenario
// (revoked when the scenario ends), calls one tool, and checks the error code, result fields,
// `noPayload`, and the `mcp.tool_call` audit entry of the call (Q-959), read through the API.
// Symptoms name the tool, codes, the manifest's own field paths and counts: never a result, an
// argument, an error message or audit content (section 17 reporting rule).
import { z } from 'zod';
import { parseIgnore, picks } from './compare/ignore.ts';
import { MCP_AUDIT, MCP_KEY, MCP_PAYLOAD_ACCESS, REVOKE_KEY } from './documents.ts';
import { CAPTURE_IN_TEXT, type Step } from './format2.ts';
import { userErrors } from './local/api.ts';
import { callTool, type McpOutcome } from './mcp-client.ts';
import { type Role, type Session, SetupError } from './target.ts';
import { admin } from './webhooks.ts';

type McpStep = Extract<Step, { do: 'mcp' }>;

/** How long a call's audit entry may take to appear after its result. */
export const AUDIT_WAIT_MS = 5_000;
const AUDIT_POLL_MS = 100;

/**
 * Result keys that carry payload (REQ-MCP-004, CR-094): the payload fields of the API and the
 * `content` of the payload tools' results (WP-840).
 */
export const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'tree',
  'content',
  'downloadUrl',
  'inputDownloadUrl',
  'expectedDownloadUrl',
  'output',
  'diff',
  'preview',
]);

/** A code as the server gives it; anything else is not shown. */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** JSON-RPC 2.0 error codes by name (SPEC-Q-1106). */
const RPC_CODES: Readonly<Record<number, string>> = {
  [-32700]: 'PARSE_ERROR',
  [-32600]: 'INVALID_REQUEST',
  [-32601]: 'METHOD_NOT_FOUND',
  [-32602]: 'INVALID_PARAMS',
  [-32603]: 'INTERNAL_ERROR',
};
const rpcCode = (code: number): string => RPC_CODES[code] ?? 'PROTOCOL_ERROR';

/** What a call returned, as the checks read it. */
export interface Interpreted {
  /** The error code, or undefined for a successful result. */
  error?: string;
  /** The JSON of the result's data block, when it has one. */
  data?: unknown;
}

/** The fenced data block `apps/mcp` puts its results in (REQ-MCP-006). */
const DATA_BLOCK = /```json spur-data\n([\s\S]*)\n```\s*$/;

/**
 * Reads an outcome (SPEC-Q-1106): a tool the server does not list for the credential is the role
 * refusal, `FORBIDDEN`; a tool error's code is the first word of its text (`CODE: message` or
 * `CODE` and a data block); a protocol error is named by its JSON-RPC code.
 */
export function interpret(outcome: McpOutcome): Interpreted {
  if (outcome.kind === 'unlisted') return { error: 'FORBIDDEN' };
  if (outcome.kind === 'rpc-error') return { error: rpcCode(outcome.code) };
  const block = DATA_BLOCK.exec(outcome.text);
  let data: unknown;
  if (block !== null) {
    try {
      data = JSON.parse(block[1] as string);
    } catch {
      data = undefined;
    }
  }
  const out: Interpreted = data === undefined ? {} : { data };
  if (!outcome.isError) return out;
  const protocol = /^MCP error (-?\d+)/.exec(outcome.text);
  if (protocol !== null) return { ...out, error: rpcCode(Number(protocol[1])) };
  const word = /^([^\s:]+)(?::|\r?\n|$)/.exec(outcome.text)?.[1] ?? '';
  return { ...out, error: CODE.test(word) ? word : '(other)' };
}

/** The first payload key anywhere in `node`, or undefined. */
export function payloadKey(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object') return undefined;
  for (const [key, value] of Object.entries(node)) {
    if (!Array.isArray(node) && PAYLOAD_KEYS.has(key)) return key;
    const inner = payloadKey(value);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** A scalar result value as text; objects and arrays have none. */
function text(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return String(v);
  return undefined;
}

/**
 * The value at a result field path: node path steps (`runs[1]/id`, `run`) and an optional final
 * `:<key>`, as `ignore` entries name JSON values (CR-037 section 7). Undefined unless the path
 * names exactly one scalar.
 */
export function resultField(data: unknown, path: string): string | undefined {
  const rule = parseIgnore(path);
  let node = data;
  for (const step of rule.steps) {
    if (!isObject(node) || !Object.hasOwn(node, step.name)) return undefined;
    node = node[step.name];
    if (Array.isArray(node)) {
      const items: unknown[] = node;
      if (step.index === undefined) continue;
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
  return text(node);
}

/** `value` with its `{{capture:<name>}}` tokens replaced; the first missing capture otherwise. */
function fill(value: string, captures: ReadonlyMap<string, string>): string | { missing: string } {
  let missing: string | undefined;
  const out = value.replace(CAPTURE_IN_TEXT, (token, name: string) => {
    const got = captures.get(name);
    if (got === undefined) missing ??= name;
    return got ?? token;
  });
  return missing === undefined ? out : { missing };
}

/** The step's arguments with captures replaced in every string (CR-037 section 7). */
export function substituteArguments(
  node: unknown,
  captures: ReadonlyMap<string, string>,
): { value: unknown } | { missing: string } {
  if (typeof node === 'string') {
    const out = fill(node, captures);
    return typeof out === 'string' ? { value: out } : out;
  }
  if (node === null || typeof node !== 'object') return { value: node };
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(node)) {
    const done = substituteArguments(value, captures);
    if ('missing' in done) return done;
    entries.push([key, done.value]);
  }
  return { value: Array.isArray(node) ? entries.map(([, v]) => v) : Object.fromEntries(entries) };
}

// --- keys --------------------------------------------------------------------------------------

/** The keys made for a scenario's `mcp` steps, one per role, revoked when the scenario ends. */
export interface McpKeys {
  keyFor(role: Role): Promise<string>;
  /** Revokes every key made; what could not be revoked, for the clean-up line. */
  revokeAll(): Promise<string[]>;
}

const keySchema = z.object({
  createApiKey: z.object({
    apiKey: z.object({ id: z.string() }).nullish(),
    secret: z.string().nullish(),
    errors: userErrors,
  }),
});
const revokeSchema = z.object({ revokeApiKey: z.object({ errors: userErrors }).nullish() });

export function mcpKeys(session: Session): McpKeys {
  const keys = new Map<Role, Promise<string>>();
  const ids: string[] = [];
  const make = async (role: Role): Promise<string> => {
    const { createApiKey } = await admin(
      session,
      'HoldoutMcpKey',
      MCP_KEY,
      { name: `Holdout runner MCP (${role})`, scopes: [role] },
      keySchema,
    );
    // Kept before anything else is checked, so a key the API made is always revoked.
    if (createApiKey.apiKey?.id !== undefined) ids.push(createApiKey.apiKey.id);
    if (createApiKey.errors.length > 0) {
      const codes = [...new Set(createApiKey.errors.map((e) => e.code))].join(', ');
      throw new SetupError(`HoldoutMcpKey failed (${codes})`);
    }
    if (typeof createApiKey.secret !== 'string' || createApiKey.apiKey?.id === undefined) {
      throw new SetupError('HoldoutMcpKey returned no key');
    }
    return createApiKey.secret;
  };
  return {
    keyFor(role) {
      let key = keys.get(role);
      if (key === undefined) {
        key = make(role);
        keys.set(role, key);
        // A failed make is tried again by the next step.
        key.catch(() => keys.delete(role));
      }
      return key;
    },
    async revokeAll() {
      let left = 0;
      for (const id of ids.splice(0)) {
        try {
          const answer = await admin(session, 'HoldoutRevokeKey', REVOKE_KEY, { id }, revokeSchema);
          if ((answer.revokeApiKey?.errors.length ?? 0) > 0) left++;
        } catch {
          left++;
        }
      }
      keys.clear();
      return left === 0 ? [] : [`mcp keys not revoked: ${left}`];
    },
  };
}

/** Sets `tenantSettings.mcpPayloadAccess` before the first step (CR-093 section 5, CR-094). */
export async function setMcpPayloadAccess(session: Session, enabled: boolean): Promise<void> {
  const schema = z.object({
    setTenantMcpPayloadAccess: z.object({
      tenant: z.object({ mcpPayloadAccess: z.boolean() }).nullish(),
      errors: userErrors,
    }),
  });
  const { setTenantMcpPayloadAccess: done } = await admin(
    session,
    'HoldoutMcpPayloadAccess',
    MCP_PAYLOAD_ACCESS,
    { enabled },
    schema,
  );
  if (done.errors.length > 0 || done.tenant?.mcpPayloadAccess !== enabled) {
    const codes = [...new Set(done.errors.map((e) => e.code))].join(', ');
    throw new SetupError(`HoldoutMcpPayloadAccess failed${codes === '' ? '' : ` (${codes})`}`);
  }
}

// --- audit -------------------------------------------------------------------------------------

interface AuditEntry {
  id: string;
  callId: string;
  tool?: string;
  continuation: boolean;
}

const auditSchema = z.object({
  auditEvents: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
    edges: z.array(
      z.object({
        node: z.object({ id: z.string(), entityId: z.string().nullish(), after: z.unknown() }),
      }),
    ),
  }),
});

/** Every `mcp.tool_call` row of the tenant: its id, call id, tool and continuation flag only. */
async function auditEntries(session: Session): Promise<AuditEntry[]> {
  const out: AuditEntry[] = [];
  let after: string | null | undefined = null;
  do {
    const { auditEvents }: z.infer<typeof auditSchema> = await admin(
      session,
      'HoldoutMcpAudit',
      MCP_AUDIT,
      { filter: { action: 'mcp.tool_call' }, after },
      auditSchema,
    );
    for (const { node } of auditEvents.edges) {
      const image = isObject(node.after) ? node.after : {};
      out.push({
        id: node.id,
        callId: node.entityId ?? node.id,
        ...(typeof image.tool === 'string' ? { tool: image.tool } : {}),
        continuation: image.continuation === true,
      });
    }
    after = auditEvents.pageInfo.hasNextPage ? auditEvents.pageInfo.endCursor : undefined;
  } while (after !== undefined && after !== null);
  return out;
}

// --- the step ----------------------------------------------------------------------------------

export interface McpEnv {
  session: Session;
  captures: ReadonlyMap<string, string>;
  keys: McpKeys;
  sleep(ms: number): Promise<void>;
  signal?: AbortSignal | undefined;
}

const safe = (error: unknown): string =>
  error instanceof SetupError ? error.message : 'unexpected error';

/** Runs one `mcp` step; the symptom, or undefined when the step holds. */
export async function mcpStep(env: McpEnv, step: McpStep): Promise<string | undefined> {
  const tool = `tool ${step.tool}`;
  const { session } = env;
  // Refused at load (SPEC-Q-1105); kept as a guard for a caller that skips the load check.
  if (step.transport === 'http') return `${tool}: transport http is not available on this target`;
  if (session.mcpStdio === undefined) return `${tool}: mcp steps are not available on this target`;
  const args = substituteArguments(step.arguments ?? {}, env.captures);
  if ('missing' in args) return `${tool}: capture ${args.missing} has not run`;
  const role = step.as ?? 'operator';
  let outcome: McpOutcome;
  let before: Set<string>;
  try {
    const key = await env.keys.keyFor(role);
    before = new Set((await auditEntries(session)).map((e) => e.id));
    outcome = await callTool(
      session.mcpStdio(key),
      step.tool,
      args.value as Record<string, unknown>,
      {
        elicitation: step.elicitation ?? 'unsupported',
        signal: env.signal,
      },
    );
  } catch (error) {
    return `${tool}: ${safe(error)}`;
  }
  const got = interpret(outcome);
  const expect = step.expect;
  if (expect.error !== undefined) {
    if (got.error === undefined) return `${tool} returned no error, expected ${expect.error}`;
    if (got.error !== expect.error)
      return `${tool} returned error ${got.error}, expected ${expect.error}`;
  } else if (got.error !== undefined && !onlyNoPayload(expect)) {
    return `${tool} returned error ${got.error}`;
  }
  for (const [path, wanted] of Object.entries(expect.fields ?? {})) {
    const value = fill(wanted, env.captures);
    if (typeof value !== 'string') return `${tool}: capture ${value.missing} has not run`;
    const actual = resultField(got.data, path);
    if (actual === undefined) return `${tool} result has no value at ${path}`;
    if (actual !== value) return `${tool} result field ${path} does not match`;
  }
  if (expect.noPayload === true) {
    const key = payloadKey(got.data);
    if (key !== undefined) return `${tool} result holds payload field ${key}`;
  }
  try {
    return await auditSymptom(env, step.tool, before, got.error === undefined);
  } catch (error) {
    return `${tool}: reading the audit log failed: ${safe(error)}`;
  }
}

const onlyNoPayload = (expect: McpStep['expect']): boolean =>
  expect.noPayload === true && expect.fields === undefined;

/**
 * The call's audit entries (Q-959, Q-977: one entry per call id, later requests of the call as
 * continuation rows). SPEC-Q-1107: a successful call has exactly one; a call that ended in an error
 * has at most one, since the MCP server refuses some calls before any API request.
 */
async function auditSymptom(
  env: McpEnv,
  tool: string,
  before: ReadonlySet<string>,
  succeeded: boolean,
): Promise<string | undefined> {
  for (let polls = AUDIT_WAIT_MS / AUDIT_POLL_MS; ; polls--) {
    const fresh = (await auditEntries(env.session)).filter((e) => !before.has(e.id));
    const calls = new Set(fresh.filter((e) => !e.continuation).map((e) => e.callId));
    const enough = succeeded ? calls.size >= 1 : true;
    if (enough || polls <= 0) {
      const expected = succeeded ? 'expected 1' : 'expected at most 1';
      if (succeeded ? calls.size !== 1 : calls.size > 1) {
        return `tool ${tool} left ${calls.size} mcp.tool_call audit entries, ${expected}`;
      }
      if (fresh.some((e) => !e.continuation && e.tool !== tool)) {
        return `tool ${tool} left an mcp.tool_call audit entry for another tool`;
      }
      return undefined;
    }
    await env.sleep(AUDIT_POLL_MS);
  }
}
