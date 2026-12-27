// Channel bindings (CR-037 section 5, WP-314g): the tokens a binding's strings may hold, the
// channel types each twin token applies to, and their replacement once a scenario's values are
// known. Messages name rules and tokens, never a value.

/**
 * The values of one channel's twin tokens: from the driver of its type (the bundle's own host and
 * port, Q-520, and the HTTP twin's URL), overlaid by what the target supplies (CR-065 section 1).
 */
export interface TwinTokens {
  host?: string;
  port?: number;
  url?: string;
  user?: string;
  hostKeys?: readonly string[];
  ca?: string;
  /** The `s3` twin bucket and its region (CR-065 section 1, WP-608g). */
  bucket?: string;
  region?: string;
  /**
   * The `as2` twin's Transfer Family ids (CR-065 section 1, WP-608h): the connector that sends to
   * the partner twin, the server that receives from it, and the scenario's own agreement.
   */
  connectorId?: string;
  serverId?: string;
  agreementId?: string;
  /** Resolved for the scenario only; never printed (the report scrubber holds it). */
  password?: string;
  /** The `s3` twin principal's keys, resolved as `password` is (CR-065 Amendment 1). */
  accessKeyId?: string;
  secretAccessKey?: string;
}

/** The tokens whose value is a secret the target resolves, and their field (CR-065). */
export const SECRET_TOKENS = {
  '{twin.password}': 'password',
  '{twin.accessKeyId}': 'accessKeyId',
  '{twin.secretAccessKey}': 'secretAccessKey',
} as const satisfies Record<string, keyof TwinTokens>;

export type SecretField = (typeof SECRET_TOKENS)[keyof typeof SECRET_TOKENS];

/** The field of a secret token, or none for any other token. */
export const secretFieldOf = (token: string): SecretField | undefined =>
  (SECRET_TOKENS as Readonly<Record<string, SecretField>>)[token];

/** A secret the target resolves when a scenario needs it (WP-608f deliverable 2). */
export interface TwinSecret {
  /** Why it cannot be resolved for a scenario under `root` (existence only, Q-885). */
  problem(root: string): string | undefined;
  /** The value; a SetupError naming the field (and variable) when it cannot be read. */
  resolve(root: string): Promise<string>;
}

/** What a target supplies for the twin of one channel type (CR-065 sections 1 and 5). */
export interface TwinValues {
  host?: string | undefined;
  port?: number | undefined;
  /** Where the runner itself reaches the twin, when it differs from the product (Q-881). */
  runnerHost?: string | undefined;
  runnerPort?: number | undefined;
  user?: string | undefined;
  hostKeys?: readonly string[] | undefined;
  ca?: string | undefined;
  bucket?: string | undefined;
  region?: string | undefined;
  connectorId?: string | undefined;
  serverId?: string | undefined;
  /**
   * True when the twin makes an agreement per scenario (`{twin.agreementId}`, WP-608h): its id
   * exists only once the scenario's setup has made it.
   */
  agreements?: boolean | undefined;
  password?: TwinSecret | undefined;
  accessKeyId?: TwinSecret | undefined;
  secretAccessKey?: TwinSecret | undefined;
}

const SERVER_TYPES = ['sftp', 'ftp', 'ftps', 'smtp', 'imap', 'pop3'];

/**
 * The channel types whose twin each `{twin.*}` token can name (CR-037 section 5, CR-065 section 1).
 * `{twin.url}` is the HTTP twin's base URL, for `http-out` only.
 */
// SPEC-Q-520 point 1: `{twin.host}` and `{twin.port}` name the host and port of the channel's
// twin as the bundle gives them, unless the target supplies its own (CR-065 section 1).
export const TWIN_TOKEN_TYPES: Readonly<Record<string, readonly string[]>> = {
  '{twin.host}': [...SERVER_TYPES, 's3'],
  '{twin.port}': [...SERVER_TYPES, 's3'],
  '{twin.url}': ['http-out'],
  '{twin.user}': SERVER_TYPES,
  '{twin.hostKeys}': ['sftp'],
  '{twin.ca}': ['ftps', 'smtp', 'imap', 'pop3'],
  '{twin.bucket}': ['s3'],
  '{twin.region}': ['s3'],
  '{twin.connectorId}': ['as2'],
  '{twin.serverId}': ['as2'],
  '{twin.agreementId}': ['as2'],
  '{twin.password}': SERVER_TYPES,
  // CR-065 Amendment 1: the keys of an `s3` channel, in its secret fields of the same name only.
  '{twin.accessKeyId}': ['s3'],
  '{twin.secretAccessKey}': ['s3'],
};

/** Tokens of one channel direction only (CR-065 section 1: `as2` (out), `as2` (in)). */
export const TWIN_TOKEN_DIRECTION: Readonly<Record<string, 'in' | 'out'>> = {
  '{twin.connectorId}': 'out',
  '{twin.serverId}': 'in',
  '{twin.agreementId}': 'in',
};

/** Every token of the token table, `{scenario}` first. */
export const TOKENS: readonly string[] = ['{scenario}', ...Object.keys(TWIN_TOKEN_TYPES)];

const FIELD: Readonly<Record<string, keyof TwinTokens>> = {
  '{twin.host}': 'host',
  '{twin.port}': 'port',
  '{twin.url}': 'url',
  '{twin.user}': 'user',
  '{twin.hostKeys}': 'hostKeys',
  '{twin.ca}': 'ca',
  '{twin.bucket}': 'bucket',
  '{twin.region}': 'region',
  '{twin.connectorId}': 'connectorId',
  '{twin.serverId}': 'serverId',
  '{twin.agreementId}': 'agreementId',
  ...SECRET_TOKENS,
};

/**
 * The tokens of one channel: the driver's (from the bundle settings) with the target's values
 * over them. `secrets` are the resolved secrets the scenario needs.
 */
export function mergeTwinTokens(
  base: TwinTokens,
  values: TwinValues | undefined,
  secrets: Partial<Record<SecretField, string | undefined>> = {},
): TwinTokens {
  const out: TwinTokens = { ...base };
  if (values?.host !== undefined) out.host = values.host;
  if (values?.port !== undefined) out.port = values.port;
  if (values?.user !== undefined) out.user = values.user;
  if (values?.hostKeys !== undefined) out.hostKeys = values.hostKeys;
  if (values?.ca !== undefined) out.ca = values.ca;
  if (values?.bucket !== undefined) out.bucket = values.bucket;
  if (values?.region !== undefined) out.region = values.region;
  if (values?.connectorId !== undefined) out.connectorId = values.connectorId;
  if (values?.serverId !== undefined) out.serverId = values.serverId;
  for (const field of Object.values(SECRET_TOKENS)) {
    const value = secrets[field];
    if (value !== undefined) out[field] = value;
  }
  return out;
}

/** The host and port the runner's own drivers use (Q-881): the runner's view when given. */
export const runnerTwinTokens = (product: TwinTokens, values?: TwinValues): TwinTokens => ({
  ...product,
  ...(values?.runnerHost === undefined ? {} : { host: values.runnerHost }),
  ...(values?.runnerPort === undefined ? {} : { port: values.runnerPort }),
});

/** Whether `token` has a value: a secret token when the target has a secret for it. */
export function hasTokenValue(token: string, twin: TwinTokens, values?: TwinValues): boolean {
  if (token === '{scenario}') return true;
  const secret = secretFieldOf(token);
  if (secret !== undefined) return values?.[secret] !== undefined;
  // WP-608h: made by the scenario's setup, before its bindings are applied.
  if (token === '{twin.agreementId}' && values?.agreements === true) return true;
  const field = FIELD[token];
  return field !== undefined && twin[field] !== undefined;
}

/** The bundle's own host and port of a channel whose driver gives no tokens. */
export function settingsTokens(settings: Record<string, unknown>): TwinTokens {
  return {
    ...(typeof settings.host === 'string' ? { host: settings.host } : {}),
    ...(typeof settings.port === 'number' ? { port: settings.port } : {}),
  };
}

const TOKEN = /\{[^{}]*\}/g;

/** The tokens in the strings of a JSON value, each once. */
export function tokensIn(value: unknown): Set<string> {
  const out = new Set<string>();
  const visit = (node: unknown): void => {
    if (typeof node === 'string') for (const t of node.match(TOKEN) ?? []) out.add(t);
    else if (node !== null && typeof node === 'object') Object.values(node).forEach(visit);
  };
  visit(value);
  return out;
}

/** The `{twin.*}` tokens of `value` that a channel of `type` (and `direction`) cannot have. */
export function misplacedTwinTokens(value: unknown, type: string, direction?: string): string[] {
  const way = direction?.toLowerCase();
  return [...tokensIn(value)]
    .filter(
      (t) =>
        TWIN_TOKEN_TYPES[t]?.includes(type) === false ||
        (way !== undefined &&
          TWIN_TOKEN_DIRECTION[t] !== undefined &&
          TWIN_TOKEN_DIRECTION[t] !== way),
    )
    .sort();
}

export type TokenValue = string | number | readonly string[];

/** A token the scenario has no value for; the message names the token only. */
export class TokenError extends Error {
  override readonly name = 'TokenError';
}

/**
 * Replaces the tokens of every string in `value` (CR-037 section 5). A string that is one token
 * whose value is a number or a list becomes that value, so `"port": "{twin.port}"` stays a number
 * and `"hostKeys": "{twin.hostKeys}"` becomes a list (CR-065 section 1).
 */
export function replaceTokens<T>(value: T, values: Readonly<Record<string, TokenValue>>): T {
  const lookup = (token: string): TokenValue => {
    const v = values[token];
    if (v === undefined) throw new TokenError(`${token} has no value for this channel`);
    return v;
  };
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const whole = node.match(TOKEN);
      if (whole?.length === 1 && whole[0] === node) return lookup(node);
      return node.replace(TOKEN, (t) => {
        const v = lookup(t);
        if (Array.isArray(v)) throw new TokenError(`${t} must be the whole value`);
        return String(v);
      });
    }
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, visit(v)]));
    }
    return node;
  };
  return visit(value) as T;
}

/** The token values of one channel of a scenario. */
export function tokenValues(scenario: string, twin: TwinTokens): Record<string, TokenValue> {
  const out: Record<string, TokenValue> = { '{scenario}': scenario };
  for (const [token, field] of Object.entries(FIELD)) {
    const v = twin[field];
    if (v !== undefined) out[token] = v;
  }
  return out;
}
