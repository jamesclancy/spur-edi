import type {
  HttpInDeps,
  HttpInHandler,
  LocaldirWatcher,
  ParsedS3Object,
  ReceiveResult,
  ReceiveSink,
  S3ChannelClient,
} from '@spur/channels';
import { createSnapshotLoader } from '@spur/config-compiler';
import type { CompiledChannel, Run } from '@spur/ports';
import { createReceiveSink, type ReceiveDeps } from '../receive/index.ts';
import type { BulkRun } from './bulk.ts';
import type { RunContext } from './deps.ts';
import {
  type EventRunInput,
  eventSink,
  runRoute,
  type SubmitInput,
  startEventRun,
  submitInbound,
} from './receive.ts';
import { reprocessFiles } from './reprocess.ts';
import { resendFiles } from './resend.ts';
import { retryArtifacts } from './retry.ts';
import {
  httpInHandler,
  type InboxOptions,
  receiveInboxObject,
  type WatchOptions,
  watchFolder,
} from './sources.ts';

export type { BulkRun, ItemProblem } from './bulk.ts';
export { checkRun, type RunCheckDeps } from './complete.ts';
export { createIngestHandler, tickRunId } from './ingest.ts';
export type { EventRunInput, SubmitInput } from './receive.ts';
export { REPROCESSED_EVENT_CODE } from './reprocess.ts';
export { RESENT_EVENT_CODE } from './resend.ts';
export {
  clearSchedulesPending,
  markSchedulesPending,
  type PendingSchedules,
  pendingSchedules,
  retryPendingSchedules,
  SCHEDULE_SYNC_MAX_MS,
  type ScheduleRetry,
  type ScheduleRetryResult,
} from './schedule-retry.ts';
export {
  derivedId,
  failedChannelFields,
  SCHEDULES_STATE_NAMESPACE,
  type ScheduleSyncDeps,
  ScheduleSyncError,
  type ScheduleSyncResult,
  scheduleIdOf,
  scheduleTarget,
  syncSchedules,
} from './schedules.ts';
export type { InboxOptions, WatchOptions } from './sources.ts';

/**
 * Starts runs (section 8 "Run modes"). Every function returns its run while the work is still queued
 * (REQ-API-009). `actor` names who asked, for the artifacts' events.
 */
export interface RunFunctions {
  startEventRun(tenantId: string, input: EventRunInput): Promise<Run>;
  runRoute(tenantId: string, routeId: string, actor: string): Promise<Run>;
  submitInbound(tenantId: string, input: SubmitInput, actor: string): Promise<Run>;
  retryArtifacts(tenantId: string, ids: readonly string[], actor: string): Promise<BulkRun>;
  reprocessFiles(tenantId: string, ids: readonly string[], actor: string): Promise<BulkRun>;
  resendFiles(
    tenantId: string,
    ids: readonly string[],
    channelId: string | undefined,
    actor: string,
  ): Promise<BulkRun>;

  /**
   * Receives each file under an event run of its own. For `as2`, `ses-in` and other sources. A
   * receive that fails leaves its run `running`: repeat it with the same run id.
   */
  readonly eventSink: ReceiveSink;
  watchFolder(tenantId: string, channel: CompiledChannel, options?: WatchOptions): LocaldirWatcher;
  receiveInboxObject(
    object: ParsedS3Object,
    client: S3ChannelClient,
    options?: InboxOptions,
  ): Promise<ReceiveResult>;
  httpInHandler(options?: Pick<HttpInDeps, 'basePath'>): HttpInHandler;
}

export function createRunFunctions(deps: ReceiveDeps): RunFunctions {
  const context: RunContext = {
    deps,
    sink: createReceiveSink(deps),
    snapshots: createSnapshotLoader(deps.adapters.configSnapshots),
  };
  // These two make a new run id for every attempt.
  const sink = eventSink(context, 'once');
  return {
    startEventRun: (...args) => startEventRun(context, ...args),
    runRoute: (...args) => runRoute(context, ...args),
    submitInbound: (...args) => submitInbound(context, ...args),
    retryArtifacts: (...args) => retryArtifacts(context, ...args),
    reprocessFiles: (...args) => reprocessFiles(context, ...args),
    resendFiles: (...args) => resendFiles(context, ...args),
    eventSink: eventSink(context, 'repeated'),
    watchFolder: (...args) => watchFolder(context, sink, ...args),
    receiveInboxObject: (...args) => receiveInboxObject(context, ...args),
    httpInHandler: (...args) => httpInHandler(context, sink, ...args),
  };
}
