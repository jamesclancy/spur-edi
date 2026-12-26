import { FirehoseClient, PutRecordBatchCommand } from '@aws-sdk/client-firehose';
import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { awsErrorInfo, classifyAwsError } from './aws-errors.ts';

/** Firehose `PutRecordBatch` limits: records and bytes per call, bytes per record. */
export const FIREHOSE_MAX_BATCH_RECORDS = 500;
export const FIREHOSE_MAX_BATCH_BYTES = 4 * 1024 * 1024;
export const FIREHOSE_MAX_RECORD_BYTES = 1000 * 1024;

const optionsSchema = z.object({
  streamName: z.string().min(1),
  /** Calls per chunk, the first included, before a record counts as failed. */
  maxAttempts: z.number().int().min(1).max(10).default(3),
  /** Backoff before attempt n+1 is `baseDelayMs * 2^(n-1)`. */
  baseDelayMs: z.number().int().min(0).default(100),
});

export interface FirehoseWriterOptions extends z.input<typeof optionsSchema> {
  client: Pick<FirehoseClient, 'send'>;
  /** Tests only; default a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** A record Firehose did not take after every attempt, by its index in the input. */
export interface FirehoseRecordFailure {
  index: number;
  errorCode: string;
}

/**
 * Groups record indexes into calls of at most `maxRecords` records and `maxBytes` bytes, in
 * order. Each size must already be at most `maxBytes`.
 */
export function chunkRecords(sizes: readonly number[], maxRecords: number, maxBytes: number) {
  const chunks: number[][] = [];
  let current: number[] = [];
  let bytes = 0;
  sizes.forEach((size, index) => {
    if (current.length === maxRecords || (current.length > 0 && bytes + size > maxBytes)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(index);
    bytes += size;
  });
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Writes records to one Data Firehose stream with `PutRecordBatch` (WP-609): calls within the
 * per-call limits, records Firehose failed retried with exponential backoff, and the ones still
 * failing returned by index. A call that fails as a whole is retried when the failure is
 * retryable (throttling, 5xx, network); a refused call (unknown stream, access) throws the
 * classified SpurError, which names no record content.
 */
export class FirehoseWriter {
  readonly #client: Pick<FirehoseClient, 'send'>;
  readonly #options: z.output<typeof optionsSchema>;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: FirehoseWriterOptions) {
    const parsed = optionsSchema.safeParse(options);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid Firehose writer options', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.#client = options.client;
    this.#options = parsed.data;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async putRecords(records: readonly Uint8Array[]): Promise<{ failed: FirehoseRecordFailure[] }> {
    const failed: FirehoseRecordFailure[] = [];
    const sendable: number[] = [];
    records.forEach((record, index) => {
      if (record.length > FIREHOSE_MAX_RECORD_BYTES)
        failed.push({ index, errorCode: 'RecordTooLarge' });
      else sendable.push(index);
    });
    const sizes = sendable.map((i) => (records[i] as Uint8Array).length);
    for (const chunk of chunkRecords(sizes, FIREHOSE_MAX_BATCH_RECORDS, FIREHOSE_MAX_BATCH_BYTES)) {
      const indexes = chunk.map((c) => sendable[c] as number);
      failed.push(...(await this.#putChunk(records, indexes)));
    }
    return { failed: failed.sort((a, b) => a.index - b.index) };
  }

  async #putChunk(records: readonly Uint8Array[], indexes: number[]) {
    const { maxAttempts, baseDelayMs, streamName } = this.#options;
    let pending = indexes.map((index) => ({ index, errorCode: 'NotSent' }));
    for (let attempt = 1; attempt <= maxAttempts && pending.length > 0; attempt += 1) {
      if (attempt > 1) await this.#sleep(baseDelayMs * 2 ** (attempt - 2));
      const command = new PutRecordBatchCommand({
        DeliveryStreamName: streamName,
        Records: pending.map((p) => ({ Data: records[p.index] as Uint8Array })),
      });
      try {
        const output = await this.#client.send(command);
        const responses = output.RequestResponses ?? [];
        pending = pending.flatMap((p, i) => {
          const errorCode = responses[i]?.ErrorCode;
          // A missing response entry is treated as failed: Firehose answers one per record.
          if (responses[i] === undefined) return [{ ...p, errorCode: 'NoResponse' }];
          return errorCode === undefined ? [] : [{ ...p, errorCode }];
        });
      } catch (error) {
        const mapped = classifyAwsError('Firehose', 'PutRecordBatch', error, {
          records: pending.length,
        });
        if (!mapped.retryable || mapped.message.endsWith('was not allowed')) throw mapped;
        const { name } = awsErrorInfo(error);
        pending = pending.map((p) => ({ ...p, errorCode: name }));
      }
    }
    return pending;
  }
}

/** The writer on the default credential chain (the function's role) for a region. */
export function createFirehoseWriter(region: string, streamName: string): FirehoseWriter {
  return new FirehoseWriter({ client: new FirehoseClient({ region }), streamName });
}
