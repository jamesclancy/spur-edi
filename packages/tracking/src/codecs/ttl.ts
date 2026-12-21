import { z } from 'zod';

/** Retention settings that drive the `ttl` attribute (section 7 "Expires", REQ-BLOB-003). */
export interface Retention {
  /** Artifacts, runs, run counters, control numbers, allocations. Default 400 days. */
  metadataDays: number;
  /** Events. Default 90 days. */
  eventDays: number;
  /** Merge batches and members. Default 30 days. */
  mergeDays: number;
}

export const DEFAULT_RETENTION: Retention = { metadataDays: 400, eventDays: 90, mergeDays: 30 };

export const retentionSchema = z.object({
  metadataDays: z.number().int().positive().default(DEFAULT_RETENTION.metadataDays),
  eventDays: z.number().int().positive().default(DEFAULT_RETENTION.eventDays),
  mergeDays: z.number().int().positive().default(DEFAULT_RETENTION.mergeDays),
});

const DAY_SECONDS = 86_400;

/** Epoch seconds of an ISO time. */
export function epochSeconds(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}

/** `ttl` value: `seconds` after `fromIso`, in epoch seconds. */
export function ttlAfterSeconds(fromIso: string, seconds: number): number {
  return epochSeconds(fromIso) + seconds;
}

/** `ttl` value: `days` after `fromIso`, in epoch seconds. */
export function ttlAfterDays(fromIso: string, days: number): number {
  return ttlAfterSeconds(fromIso, days * DAY_SECONDS);
}
