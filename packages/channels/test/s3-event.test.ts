import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { isSpurError, type SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { parseS3Event, receiveS3Object } from '../src/s3/event.ts';
import { CONTRACT_BYTES, createReferenceSink, MemoryS3Server, readAll } from '../testing/index.ts';
import { CHANNEL_ID, TENANT } from './helpers.ts';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8'));

const BUCKET = 'spur-dev-payloads';
const RUN_ID = '0190a8f0-0000-7000-8000-0000000000e1';
const KEY = `t/${TENANT}/inbox/${CHANNEL_ID}/ORDERS 2026-06-01(1).edi`;

const channel: CompiledChannel = {
  id: CHANNEL_ID,
  code: 'push',
  name: 'Push channel',
  direction: 'in',
  type: 's3',
  settings: { bucket: BUCKET },
  timezone: 'UTC',
  archive: false,
};

function catchError(work: () => unknown): SpurError {
  try {
    work();
  } catch (error) {
    if (isSpurError(error)) return error;
    throw error;
  }
  throw new Error('expected an error');
}

function setup() {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const server = new MemoryS3Server({ clock });
  server.createBucket(BUCKET);
  server.putObject(BUCKET, KEY, CONTRACT_BYTES);
  server.putObject(BUCKET, `t/${TENANT}/inbox/${CHANNEL_ID}/other.edi`, CONTRACT_BYTES);
  const blobs = new MemoryBlobStore({ clock });
  const sink = createReferenceSink({
    blobs,
    tracking: createMemoryTrackingStore({ clock }),
    clock,
  });
  const client = server.factory({ region: 'us-east-1', forcePathStyle: false });
  return { server, blobs, sink, client };
}

describe('parseS3Event and receiveS3Object (WP-402 AC2, event path)', () => {
  it('REQ-CH-002 event path: an inbox key is parsed to tenant, channel and decoded key', () => {
    expect(parseS3Event(fixture('s3-event-inbox-put.json'))).toEqual([
      {
        tenantId: TENANT,
        channelId: CHANNEL_ID,
        bucket: BUCKET,
        key: KEY,
        uploadId: 'ORDERS 2026-06-01(1).edi',
        size: 512,
      },
    ]);
  });

  it('REQ-CH-002 event path: the sink is called exactly once, for exactly that key', async () => {
    const { server, blobs, sink, client } = setup();
    const [parsed] = parseS3Event(fixture('s3-event-inbox-put.json'));
    if (parsed === undefined) throw new Error('no record');
    const result = await receiveS3Object(parsed, { client, sink, channel, runId: RUN_ID });
    expect(sink.received).toHaveLength(1);
    expect(sink.received[0]).toMatchObject({
      artifactId: result.artifactId,
      tenantId: TENANT,
      channelId: CHANNEL_ID,
      filename: 'ORDERS 2026-06-01(1).edi',
    });
    expect(await readAll(await blobs.get(sink.received[0]?.blobKey ?? ''))).toEqual(CONTRACT_BYTES);
    expect(server.log.filter((op) => op.op === 'get')).toEqual([{ op: 'get', key: KEY }]);
    // No post-action on the platform's own inbox.
    expect(server.keys(BUCKET)).toContain(KEY);
  });

  it('REQ-CH-002 event path: a key outside t/<tenantId>/inbox/<channelId>/ is CONFIG_INVALID', () => {
    const error = catchError(() => parseS3Event(fixture('s3-event-outside-inbox.json')));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(error.toJSON())).not.toContain('/in/2026');
  });

  it.each([
    ['a nested key', `t/${TENANT}/inbox/${CHANNEL_ID}/sub/file.edi`],
    ['a folder marker', `t/${TENANT}/inbox/${CHANNEL_ID}/`],
    ['a tenant that is not a UUID', `t/acme/inbox/${CHANNEL_ID}/file.edi`],
    ['a channel that is not a UUID', `t/${TENANT}/inbox/sftp/file.edi`],
    ['a dot-dot upload id', `t/${TENANT}/inbox/${CHANNEL_ID}/..`],
    ['bad URL encoding', `t/${TENANT}/inbox/${CHANNEL_ID}/%E0%A4%A`],
  ])('REQ-CH-002 event path: %s is rejected with CONFIG_INVALID', (_label, key) => {
    const event = fixture('s3-event-inbox-put.json') as {
      Records: { s3: { object: { key: string } } }[];
    };
    const [record] = event.Records;
    if (record === undefined) throw new Error('no record');
    record.s3.object.key = key;
    expect(catchError(() => parseS3Event(event)).code).toBe('CONFIG_INVALID');
  });

  it.each([
    ['not an object', 'hello'],
    ['no records', { Records: [] }],
    [
      'a record without s3',
      { Records: [{ eventSource: 'aws:s3', eventName: 'ObjectCreated:Put' }] },
    ],
    [
      'another event source',
      {
        Records: [
          {
            eventSource: 'aws:sqs',
            eventName: 'ObjectCreated:Put',
            s3: { bucket: { name: BUCKET }, object: { key: KEY } },
          },
        ],
      },
    ],
  ])('REQ-CH-002 event path: a malformed event (%s) is rejected by Zod', (_label, event) => {
    const error = catchError(() => parseS3Event(event));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.cause).toBeInstanceOf(ZodError);
  });

  it('REQ-CH-002 event path: records other than ObjectCreated are left out', () => {
    const event = fixture('s3-event-inbox-put.json') as { Records: { eventName: string }[] };
    const [record] = event.Records;
    if (record === undefined) throw new Error('no record');
    record.eventName = 'ObjectRemoved:Delete';
    expect(parseS3Event(event)).toEqual([]);
  });

  it('REQ-CH-002 event path: a channel other than the one the key names is CONFIG_INVALID', async () => {
    const { sink, client } = setup();
    const [parsed] = parseS3Event(fixture('s3-event-inbox-put.json'));
    if (parsed === undefined) throw new Error('no record');
    const other = { ...channel, id: '0190a8f0-0000-7000-8000-0000000000c2' };
    await expect(
      receiveS3Object(parsed, { client, sink, channel: other, runId: RUN_ID }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    const outbound = { ...channel, direction: 'out' as const };
    await expect(
      receiveS3Object(parsed, { client, sink, channel: outbound, runId: RUN_ID }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(sink.received).toHaveLength(0);
  });
});
