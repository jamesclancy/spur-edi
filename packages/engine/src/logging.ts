import { idSchema, isSpurError, stageSchema, traceparentSchema } from '@spur/domain';

/** Structured log sink. Never pass payload content or secrets (REQ-CON-008). */
export interface LogSink {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

/** The fields every engine log line carries; null only when an invalid message lacks them. */
export interface Correlation {
  tenantId: string | null;
  runId: string | null;
  artifactId: string | null;
  stage: string | null;
  traceId: string | null;
}

/** Reads the correlation fields of an unvalidated message, keeping only well-formed values. */
export function correlationOf(message: unknown): Correlation {
  const job = (typeof message === 'object' && message !== null ? message : {}) as Record<
    string,
    unknown
  >;
  const id = (value: unknown): string | null => idSchema.safeParse(value).data ?? null;
  return {
    tenantId: id(job.tenantId),
    runId: id(job.runId),
    artifactId: id(job.artifactId),
    stage: stageSchema.safeParse(job.stage).data ?? null,
    traceId: traceparentSchema.safeParse(job.traceparent).data?.split('-')[1] ?? null,
  };
}

/** Adds the correlation fields to every line; a line's own data cannot replace them. */
export function withCorrelation(sink: LogSink, fields: Correlation): LogSink {
  return {
    info: (message, data) => sink.info(message, { ...data, ...fields }),
    warn: (message, data) => sink.warn(message, { ...data, ...fields }),
    error: (message, data) => sink.error(message, { ...data, ...fields }),
  };
}

/** Name and catalogue code only: the message of an unknown error can carry payload text. */
export function errorFields(error: unknown): { errorName: string; code: string } {
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    code: isSpurError(error) ? error.code : 'INTERNAL',
  };
}
