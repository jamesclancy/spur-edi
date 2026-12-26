import { createHash } from 'node:crypto';
import { summarize } from './report/latency.ts';
import { QUERY_KINDS, type QueryKind, type QuerySummary } from './report/summary.ts';

/** Operation names of the web build's documents for each kind (section 14 monitoring queries). */
export const DEFAULT_OPERATIONS: Record<QueryKind, string> = {
  list: 'ArtifactList',
  search: 'PaletteArtifacts',
  stats: 'Dashboard',
};

/**
 * The manifest id of each kind's operation, found by its operation name in a persisted-document
 * manifest (REQ-API-006). Requests send the id only, never the document text.
 */
export function documentIds(
  manifest: Record<string, string>,
  operations: Record<QueryKind, string> = DEFAULT_OPERATIONS,
): Record<QueryKind, string> {
  const ids = {} as Record<QueryKind, string>;
  for (const kind of QUERY_KINDS) {
    const op = operations[kind];
    const pattern = new RegExp(`^\\s*query\\s+${op}\\b`);
    const found = Object.entries(manifest).find(([, text]) => pattern.test(text));
    if (found === undefined) throw new Error(`The manifest has no query ${op}`);
    ids[kind] = found[0].startsWith('sha256:') ? found[0] : `sha256:${found[0]}`;
  }
  return ids;
}

const MESSAGE_TYPES = ['ORDERS', 'INVOIC', 'DESADV', '850', '810', '856'];
const FILTERS: Record<string, unknown>[] = [
  { status: ['ERROR'] },
  { kind: 'FILE', direction: 'IN' },
  { kind: 'DOCUMENT', status: ['OK'] },
  { direction: 'OUT', ackState: ['OVERDUE'] },
];

/** A uniform number in [0, 1) for request `n` of a run with `seed`. */
const random = (seed: string, n: number): number =>
  createHash('sha256').update(`${seed}/q/${n}`).digest().readUInt32BE(0) / 2 ** 32;
const pick = <T>(items: readonly T[], r: number): T => items[Math.floor(r * items.length)] as T;

/**
 * Request `n` of the mix: in every ten, six filtered lists (half by message type), three
 * searches by business reference (the seeder's `PO-<7 digits>`) and one stats query, all over the
 * whole window (NFR-04: 90 days).
 */
export function queryRequest(
  n: number,
  window: { from: string; to: string },
  seed: string,
): [QueryKind, Record<string, unknown>] {
  const slot = n % 10;
  const r = random(seed, n);
  if (slot < 6) {
    const extra = slot % 2 === 1 ? pick(FILTERS, r) : { messageType: pick(MESSAGE_TYPES, r) };
    return ['list', { filter: { ...window, ...extra }, first: 50 }];
  }
  if (slot < 9) {
    const ref = String(Math.floor(r * 10_000_000)).padStart(7, '0');
    return ['search', { q: `PO-${ref}`, ...window }];
  }
  return ['stats', { ...window, bucket: 'DAY' }];
}

export interface QueryRunOptions {
  url: string;
  apiKey: string;
  documents: Record<QueryKind, string>;
  /** Queries a second, started on schedule whatever the answers take. */
  rate: number;
  durationSeconds: number;
  window: { from: string; to: string };
  seed: string;
  maxInFlight: number;
}

export interface QueryRunDeps {
  fetch: typeof fetch;
  /** A monotonic clock in milliseconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * The console query mix at a constant arrival rate against the GraphQL API with an API key
 * (NFR-04). A query fails when the answer is not 200 or carries `errors`; latency is measured on
 * every answer, per kind.
 */
export async function runQueries(o: QueryRunOptions, deps: QueryRunDeps): Promise<QuerySummary> {
  const total = Math.max(1, Math.round(o.rate * o.durationSeconds));
  const latencies: Record<QueryKind, number[]> = { list: [], search: [], stats: [] };
  const inFlight = new Set<Promise<void>>();
  let errors = 0;
  let lastEnd = 0;
  const start = deps.now();
  const ask = async (n: number): Promise<void> => {
    const [kind, variables] = queryRequest(n, o.window, o.seed);
    const began = deps.now();
    try {
      const response = await deps.fetch(o.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` },
        body: JSON.stringify({ documentId: o.documents[kind], variables }),
      });
      const body = (await response.json().catch(() => ({ errors: ['not json'] }))) as {
        errors?: unknown;
      };
      latencies[kind].push(deps.now() - began);
      if (response.status !== 200 || body.errors !== undefined) errors += 1;
    } catch {
      errors += 1;
    }
  };
  for (let n = 0; n < total; n += 1) {
    const wait = start + (n * 1000) / o.rate - deps.now();
    if (wait > 0) await deps.sleep(wait);
    while (inFlight.size >= o.maxInFlight) await Promise.race(inFlight);
    const query: Promise<void> = ask(n).finally(() => {
      lastEnd = Math.max(lastEnd, deps.now());
      inFlight.delete(query);
    });
    inFlight.add(query);
  }
  await Promise.all(inFlight);
  const elapsedMs = Math.max((total * 1000) / o.rate, lastEnd - start);
  const latencyMs: QuerySummary['latencyMs'] = {};
  for (const kind of QUERY_KINDS) {
    if (latencies[kind].length > 0) latencyMs[kind] = summarize(latencies[kind]);
  }
  return {
    kind: 'queries',
    targetRate: o.rate,
    requests: total,
    errors,
    elapsedSeconds: Math.round(elapsedMs) / 1000,
    latencyMs,
  };
}
