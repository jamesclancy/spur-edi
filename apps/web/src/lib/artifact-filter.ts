import { z } from 'zod';
import type { ArtifactFilter, StatsBucket } from '../gql/graphql';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Time range presets; `24h` is the default (WP-507). 400 days is the REQ-BLOB-003 retention. */
export const RANGES = {
  '24h': { label: 'Last 24 hours', ms: DAY },
  '7d': { label: 'Last 7 days', ms: 7 * DAY },
  '30d': { label: 'Last 30 days', ms: 30 * DAY },
  '400d': { label: 'Last 400 days', ms: 400 * DAY },
} as const;
export type RangeKey = keyof typeof RANGES;
export const DEFAULT_RANGE: RangeKey = '24h';
/**
 * The range links to one partner's lists open with (WP-856): a partner may send weekly or monthly,
 * so the 24-hour default would often show an empty list.
 */
export const PARTNER_RANGE: RangeKey = '30d';

export interface TimeWindow {
  from: string;
  to: string;
}

const instant = z.iso.datetime({ offset: true });
const rangeKey = z.enum(Object.keys(RANGES) as [RangeKey, ...RangeKey[]]);
const status = z.enum(['QUEUED', 'PROCESSING', 'OK', 'ERROR', 'DISCARDED', 'SUPERSEDED']);
const stage = z.enum(['RECEIVED', 'PARSED', 'TRANSLATED', 'ENVELOPED', 'SENT']);
const ackState = z.enum(['NONE', 'EXPECTED', 'ACCEPTED', 'PARTIAL', 'REJECTED', 'OVERDUE']);
const text = z.string().trim().min(1).max(200);

/** The window ending at `now` for a preset. */
export function rangeWindow(range: RangeKey, now: Date): TimeWindow {
  return { from: new Date(now.getTime() - RANGES[range].ms).toISOString(), to: now.toISOString() };
}

/** The selected preset, `custom` for explicit `from` and `to`, or the default. */
export function selectedRange(params: URLSearchParams): RangeKey | 'custom' {
  if (
    instant.safeParse(params.get('from')).success &&
    instant.safeParse(params.get('to')).success
  ) {
    return 'custom';
  }
  return rangeKey.safeParse(params.get('range')).data ?? DEFAULT_RANGE;
}

/** The window in the URL: explicit `from` and `to`, else the `range` preset ending at `now`. */
export function windowFrom(params: URLSearchParams, now: Date): TimeWindow {
  const range = selectedRange(params);
  if (range !== 'custom') return rangeWindow(range, now);
  return {
    from: new Date(params.get('from') ?? '').toISOString(),
    to: new Date(params.get('to') ?? '').toISOString(),
  };
}

/** Hourly buckets for up to two days, daily beyond. */
export function bucketFor(window: TimeWindow): StatsBucket {
  return Date.parse(window.to) - Date.parse(window.from) <= 2 * DAY ? 'HOUR' : 'DAY';
}

/** The artifact window one stats point covers: `[at, at + bucket)`, as an inclusive filter. */
export function bucketWindow(at: string, bucket: StatsBucket): TimeWindow {
  const start = Date.parse(at);
  const end = start + (bucket === 'HOUR' ? HOUR : DAY) - 1;
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
}

function list<T extends string>(schema: z.ZodType<T>, raw: string | null): T[] | undefined {
  if (!raw) return undefined;
  const values = raw.split(',').flatMap((v) => schema.safeParse(v.trim()).data ?? []);
  return values.length > 0 ? values : undefined;
}

/** The URL search params a list screen reads into `ArtifactFilter` (REQ-WEB-005). */
export const FILTER_PARAMS = [
  'status',
  'stage',
  'ackState',
  'partnerId',
  'routeId',
  'channelId',
  'messageType',
  'businessRef',
  'controlRef',
  'filename',
  'test',
] as const;

/**
 * The `ArtifactFilter` for a screen: its fixed `base` (for example `status: [ERROR]` on Errors)
 * over the URL's filter params and window. Params are validated with Zod; invalid values drop.
 */
export function artifactFilterFrom(
  params: URLSearchParams,
  base: Partial<ArtifactFilter>,
  now: Date,
): ArtifactFilter {
  const filter: ArtifactFilter = { ...windowFrom(params, now) };
  const statuses = list(status, params.get('status'));
  const stages = list(stage, params.get('stage'));
  const acks = list(ackState, params.get('ackState'));
  if (statuses) filter.status = statuses;
  if (stages) filter.stage = stages;
  if (acks) filter.ackState = acks;
  for (const key of [
    'partnerId',
    'routeId',
    'channelId',
    'messageType',
    'businessRef',
    'controlRef',
    'filename',
  ] as const) {
    const value = text.safeParse(params.get(key)).data;
    if (value !== undefined) filter[key] = value;
  }
  const test = params.get('test');
  if (test === 'true' || test === 'false') filter.test = test === 'true';
  return { ...filter, ...base };
}

/** A link to a list screen under the tenant, with its filter in the query string. */
export function listHref(
  tenant: string,
  screen: string,
  params: Record<string, string | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  const path = `/t/${tenant}/${screen}`;
  return query.size > 0 ? `${path}?${query}` : path;
}

export type DrillKey = 'filesReceived' | 'documents' | 'filesSent' | 'errors' | 'ackOverdue';

/**
 * The list whose filter reproduces each Dashboard count (section 14 "Drill into any number"),
 * matching how WP-504 computes `StatsTotals` (Q-078).
 */
export function drillHref(tenant: string, key: DrillKey, window: TimeWindow): string {
  switch (key) {
    case 'filesReceived':
      return listHref(tenant, 'inbound', { ...window });
    case 'documents':
      return listHref(tenant, 'documents', { ...window });
    case 'filesSent':
      return listHref(tenant, 'outbound', { ...window, stage: 'SENT' });
    case 'errors':
      return listHref(tenant, 'errors', { ...window });
    case 'ackOverdue':
      return listHref(tenant, 'outbound', { ...window, ackState: 'OVERDUE' });
  }
}
