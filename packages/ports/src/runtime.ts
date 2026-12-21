import type { TokenVerifier } from './auth.ts';
import type { BlobStore } from './blob.ts';
import type { Clock } from './clock.ts';
import type { ConfigSnapshots } from './config.ts';
import type { Mailer } from './mail.ts';
import type { JobConsumer, JobQueue } from './queue.ts';
import type { ScheduleStore } from './schedule.ts';
import type { ScriptRuntime } from './script-runtime.ts';
import type { SearchIndex } from './search.ts';
import type { SecretStore } from './secrets.ts';
import type { TrackingStore } from './tracking.ts';

/** `SPUR_RUNTIME` values (REQ-ARC-002). */
export type Runtime = 'aws' | 'local' | 'memory';

/** One instance per port, selected at process start by `SPUR_RUNTIME`. */
export interface AdapterSet {
  blobs: BlobStore;
  queue: JobQueue;
  consumer: JobConsumer;
  tracking: TrackingStore;
  search: SearchIndex;
  configSnapshots: ConfigSnapshots;
  schedules: ScheduleStore;
  secrets: SecretStore;
  clock: Clock;
  mailer: Mailer;
  tokens: TokenVerifier;
  scripts: ScriptRuntime;
}

export function isRuntime(value: unknown): value is Runtime {
  return value === 'aws' || value === 'local' || value === 'memory';
}
