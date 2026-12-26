import { randomUUID } from 'node:crypto';
import {
  CreateDeliveryStreamCommand,
  FirehoseClient,
  PutRecordBatchCommand,
  type PutRecordBatchCommandOutput,
} from '@aws-sdk/client-firehose';
import {
  CreateBucketCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { FirehoseWriter } from '../../src/index.ts';

// WP-609 AC3: the Firehose writer against the moto server (Q-697). Moto delivers each call's
// records to its S3 destination at once, so the objects show what Firehose accepted.

const endpoint = inject('motoEndpoint');
// Placeholders for a throwaway emulator, not secrets.
const config = {
  endpoint,
  region: 'eu-west-1',
  credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' },
};
const firehose = new FirehoseClient(config);
const s3 = new S3Client({ ...config, forcePathStyle: true });
afterAll(() => {
  firehose.destroy();
  s3.destroy();
});

async function newStream(): Promise<{ streamName: string; delivered: () => Promise<string[]> }> {
  const id = randomUUID().slice(0, 8);
  const bucket = `spur-analytics-${id}`;
  const streamName = `spur-test-analytics-${id}`;
  await s3.send(
    new CreateBucketCommand({
      Bucket: bucket,
      CreateBucketConfiguration: { LocationConstraint: 'eu-west-1' },
    }),
  );
  await firehose.send(
    new CreateDeliveryStreamCommand({
      DeliveryStreamName: streamName,
      DeliveryStreamType: 'DirectPut',
      ExtendedS3DestinationConfiguration: {
        BucketARN: `arn:aws:s3:::${bucket}`,
        RoleARN: 'arn:aws:iam::123456789012:role/spur-test-analytics-firehose',
      },
    }),
  );
  const delivered = async () => {
    const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket }));
    const lines: string[] = [];
    for (const { Key } of listed.Contents ?? []) {
      const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }));
      lines.push(...((await object.Body?.transformToString()) ?? '').split('\n').filter(Boolean));
    }
    return lines.sort();
  };
  return { streamName, delivered };
}

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => new TextEncoder().encode(`{"n":${i}}\n`));
const expected = (n: number) => Array.from({ length: n }, (_, i) => `{"n":${i}}`).sort();

describe('FirehoseWriter against moto (WP-609)', () => {
  it('Q-697 AC3 delivers every record of a batch larger than one call', async () => {
    const { streamName, delivered } = await newStream();
    const writer = new FirehoseWriter({ client: firehose, streamName });
    expect(await writer.putRecords(rows(1_200))).toEqual({ failed: [] });
    expect(await delivered()).toEqual(expected(1_200));
  });

  it('Q-697 AC3 a partial failure is retried and every record lands once', async () => {
    const { streamName, delivered } = await newStream();
    // Moto never fails part of a call, so the first call holds back record 2 and answers for it
    // as Firehose does on a partial failure; every call still goes to moto.
    let first = true;
    const client = {
      send: async (command: PutRecordBatchCommand): Promise<PutRecordBatchCommandOutput> => {
        if (!first) return firehose.send(command);
        first = false;
        const records = command.input.Records ?? [];
        const sent = await firehose.send(
          new PutRecordBatchCommand({
            ...command.input,
            Records: records.filter((_, i) => i !== 2),
          }),
        );
        const responses = [...(sent.RequestResponses ?? [])];
        responses.splice(2, 0, { ErrorCode: 'ServiceUnavailableException', ErrorMessage: 'x' });
        return { ...sent, FailedPutCount: 1, RequestResponses: responses };
      },
    } as unknown as FirehoseClient;
    const writer = new FirehoseWriter({ client, streamName, sleep: async () => {} });
    expect(await writer.putRecords(rows(5))).toEqual({ failed: [] });
    expect(await delivered()).toEqual(expected(5));
  });

  it('Q-697 AC3 an unknown stream is a typed configuration error', async () => {
    const writer = new FirehoseWriter({ client: firehose, streamName: `missing-${randomUUID()}` });
    await expect(writer.putRecords(rows(1))).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});
