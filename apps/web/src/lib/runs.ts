import { z } from 'zod';
import type { RunFilter } from '../gql/graphql';
import { windowFrom } from './artifact-filter';

const status = z.enum(['RUNNING', 'OK', 'ERROR']);
const trigger = z.enum(['SCHEDULE', 'EVENT', 'MANUAL', 'RETRY', 'REPROCESS', 'RESEND']);
const text = z.string().trim().min(1).max(200);

export const RUN_STATUSES = status.options;
export const RUN_TRIGGERS = trigger.options;

function list<T extends string>(schema: z.ZodType<T>, raw: string | null): T[] | undefined {
  if (!raw) return undefined;
  const values = raw.split(',').flatMap((v) => schema.safeParse(v.trim()).data ?? []);
  return values.length > 0 ? values : undefined;
}

/**
 * The `RunFilter` in the URL (REQ-WEB-005): `status`, `trigger`, `routeId` and the time range,
 * validated with Zod; invalid values drop.
 */
export function runFilterFrom(params: URLSearchParams, now: Date): RunFilter {
  const filter: RunFilter = { ...windowFrom(params, now) };
  const statuses = list(status, params.get('status'));
  const triggers = list(trigger, params.get('trigger'));
  const routeId = text.safeParse(params.get('routeId')).data;
  if (statuses) filter.status = statuses;
  if (triggers) filter.trigger = triggers;
  if (routeId !== undefined) filter.routeId = routeId;
  return filter;
}

/** How long a run took, for example `10m 0s`; `running` until it has ended. */
export function formatDuration(startedAt: string, endedAt: string | null | undefined): string {
  if (!endedAt) return 'running';
  const seconds = Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
