// Channel bindings (CR-037 section 5, WP-314g): the tokens a binding's strings may hold, the
// channel types each twin token applies to, and their replacement once a scenario's values are
// known. Messages name rules and tokens, never a value.

/** The values of one channel's twin tokens, from the driver of its type. */
export interface TwinTokens {
  host?: string;
  port?: number;
  url?: string;
}

/**
 * The channel types whose twin each `{twin.*}` token can name. `{twin.url}` is the HTTP twin's
 * base URL, for `http-out` only (CR-037 section 5).
 */
// SPEC-Q-520 point 1: `{twin.host}` and `{twin.port}` name the host and port of the channel's
// twin as the bundle gives them, for the types whose twin the runner reaches at a host and port.
export const TWIN_TOKEN_TYPES: Readonly<Record<string, readonly string[]>> = {
  '{twin.host}': ['sftp', 'ftp', 'ftps', 's3'],
  '{twin.port}': ['sftp', 'ftp', 'ftps', 's3'],
  '{twin.url}': ['http-out'],
};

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

/** The `{twin.*}` tokens of `value` that a channel of `type` cannot have. */
export function misplacedTwinTokens(value: unknown, type: string): string[] {
  return [...tokensIn(value)].filter((t) => TWIN_TOKEN_TYPES[t]?.includes(type) === false).sort();
}

/** A token the scenario has no value for; the message names the token only. */
export class TokenError extends Error {
  override readonly name = 'TokenError';
}

/**
 * Replaces the tokens of every string in `value` (CR-037 section 5). A string that is one token
 * whose value is a number becomes that number, so `"port": "{twin.port}"` stays a number.
 */
export function replaceTokens<T>(value: T, values: Readonly<Record<string, string | number>>): T {
  const lookup = (token: string): string | number => {
    const v = values[token];
    if (v === undefined) throw new TokenError(`${token} has no value for this channel`);
    return v;
  };
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const whole = node.match(TOKEN);
      if (whole?.length === 1 && whole[0] === node) return lookup(node);
      return node.replace(TOKEN, (t) => String(lookup(t)));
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
export function tokenValues(scenario: string, twin: TwinTokens): Record<string, string | number> {
  return {
    '{scenario}': scenario,
    ...(twin.host === undefined ? {} : { '{twin.host}': twin.host }),
    ...(twin.port === undefined ? {} : { '{twin.port}': twin.port }),
    ...(twin.url === undefined ? {} : { '{twin.url}': twin.url }),
  };
}
