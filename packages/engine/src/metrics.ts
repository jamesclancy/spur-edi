import type { Clock } from '@spur/ports';

export const METRIC_NAMESPACE = 'Spur';

/** The section 16 metrics and their CloudWatch units. */
export const METRIC_UNITS = {
  FilesReceived: 'Count',
  DocumentsParsed: 'Count',
  DocumentsTranslated: 'Count',
  FilesSent: 'Count',
  Errors: 'Count',
  AckOverdue: 'Count',
  StageDurationMs: 'Milliseconds',
  MappingDurationMs: 'Milliseconds',
  QueueAgeSeconds: 'Seconds',
  ChannelPollFailures: 'Count',
  IndexLagSeconds: 'Seconds',
  WriteUnitsPerDocument: 'Count',
  /** Items the queued safety net re-sent in one 15-minute pass (CR-035 Decision 4). */
  QueuedResent: 'Count',
  /** Tenant alert notifications that failed after their retry (CR-042). */
  AlertDeliveryFailures: 'Count',
  /** Webhook jobs the indexer could not send; the stream retries them (CR-092). */
  WebhookEnqueueFailed: 'Count',
  /** Webhook events the indexer dropped: out of bounds, or an image not matching its key. */
  WebhookEventsDropped: 'Count',
  /** Synchronous validate and translate calls, by `endpoint` and `outcome` (REQ-API-015). */
  SyncCalls: 'Count',
  /** Their duration, by `endpoint` and `outcome`. */
  SyncDurationMs: 'Milliseconds',
} as const;
export type MetricName = keyof typeof METRIC_UNITS;

export type MetricsSink = (line: string) => void;

export interface Metrics {
  /** Emits one value. Keep dimensions low in cardinality: never an artifact or run id. */
  emit(name: MetricName, value: number, dimensions?: Record<string, string>): void;
}

/** Writes CloudWatch embedded metric format lines; `base` dimensions go on every metric. */
export function createMetrics(
  sink: MetricsSink,
  clock: Clock,
  base: Record<string, string> = {},
): Metrics {
  return {
    emit(name, value, extra = {}) {
      const dimensions = { ...base, ...extra };
      sink(
        JSON.stringify({
          _aws: {
            Timestamp: clock.now().getTime(),
            CloudWatchMetrics: [
              {
                Namespace: METRIC_NAMESPACE,
                Dimensions: [Object.keys(dimensions)],
                Metrics: [{ Name: name, Unit: METRIC_UNITS[name] }],
              },
            ],
          },
          ...dimensions,
          [name]: value,
        }),
      );
    },
  };
}
