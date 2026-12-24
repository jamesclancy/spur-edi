/**
 * Params every list on a screen shares: the time window and the grouping choice. Everything
 * else (filters, `after` cursor, drill-downs) a second list keeps under its own prefix, so two
 * server-paginated lists page separately and one link restores both (REQ-WEB-005, WP-507b).
 */
export const SHARED_PARAMS: readonly string[] = ['range', 'from', 'to', 'group'];

/** The view a prefixed list reads: the shared params plus its own, with the prefix removed. */
export function scopedParams(params: URLSearchParams, prefix: string): URLSearchParams {
  const out = new URLSearchParams();
  for (const key of SHARED_PARAMS) {
    const value = params.get(key);
    if (value !== null) out.set(key, value);
  }
  for (const [key, value] of params) {
    if (key.startsWith(prefix)) out.set(key.slice(prefix.length), value);
  }
  return out;
}

/** The view the unprefixed list reads: every param except those a prefixed list keeps. */
export function unscopedParams(params: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams();
  for (const [key, value] of params) if (!key.includes('.')) out.append(key, value);
  return out;
}

/** The page params after a prefixed list changed its view to `local`; other params stay. */
export function withScopedParams(
  params: URLSearchParams,
  prefix: string,
  local: URLSearchParams,
): URLSearchParams {
  const next = new URLSearchParams();
  for (const [key, value] of params) if (!key.startsWith(prefix)) next.append(key, value);
  for (const [key, value] of local) {
    if (!SHARED_PARAMS.includes(key)) next.set(`${prefix}${key}`, value);
  }
  return next;
}

/** True for any list's cursor: `after` or `<prefix>after`. */
export const isCursorParam = (key: string) => key === 'after' || key.endsWith('.after');
