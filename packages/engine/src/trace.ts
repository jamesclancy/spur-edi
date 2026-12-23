import { randomBytes } from 'node:crypto';
import { isValidTraceparent, SpurError } from '@spur/domain';

/** The span of one stage run (W3C Trace Context). */
export interface TraceContext {
  /** The same for every stage of a file (section 16). */
  readonly traceId: string;
  /** This stage run's own span id. */
  readonly spanId: string;
  /** Span id of the job's sender. */
  readonly parentSpanId: string;
  /** Header for outgoing jobs: the same trace with this span as parent. */
  readonly traceparent: string;
}

/** The `traceparent` of a new, sampled trace, for work no job started. */
export function newTraceparent(): string {
  return `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
}

/** Opens a span under an incoming `traceparent`. The sampled flag is kept. */
export function childTrace(traceparent: string): TraceContext {
  if (!isValidTraceparent(traceparent)) {
    throw new SpurError('INTERNAL', 'Invalid W3C traceparent');
  }
  const [, traceId, parentSpanId, flags] = traceparent.split('-') as [
    string,
    string,
    string,
    string,
  ];
  const spanId = randomBytes(8).toString('hex');
  const sampled = (Number.parseInt(flags, 16) & 1) === 1 ? '01' : '00';
  return { traceId, spanId, parentSpanId, traceparent: `00-${traceId}-${spanId}-${sampled}` };
}
