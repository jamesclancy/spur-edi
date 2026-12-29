import { Readable } from 'node:stream';
import { createAdapters } from '@spur/adapters-local';
import type { IncomingFile, ReceiveSink } from '@spur/channels';
import { MemoryS3Server } from '@spur/channels/testing';
import { createSnapshotLoader } from '@spur/config-compiler';
import { createRunFunctions } from '@spur/engine';
import type { AdapterSet, CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { createReceiveEventHandler, inboxReader } from '../src/receive-event.ts';
import s3Created from './fixtures/eventbridge-s3-object-created.json' with { type: 'json' };
import mdnCompleted from './fixtures/transfer-as2-mdn-receive-completed.json' with { type: 'json' };
import as2Payload from './fixtures/transfer-as2-payload-receive-completed.json' with {
  type: 'json',
};
import { channelRegistry, type LogLine, recordingLog, TENANT } from './support.ts';

// WP-602c deliverable 1: the `job-ingest` router over memory adapters. The fixtures follow the
// event examples of the Amazon S3 and AWS Transfer Family documentation.

const BUCKET = 'spur-test-payloads';
const S3_CHANNEL = '01900000-0000-7000-8000-0000000000c1';
const AS2_CHANNEL = '01900000-0000-7000-8000-0000000000c2';
const SES_CHANNEL = '01900000-0000-7000-8000-0000000000c3';
const SFTP_SERVER_CHANNEL = '01900000-0000-7000-8000-0000000000c4';
const OUT_FILE = '01900000-0000-7000-8000-0000000000f1';
const BYTES = 'UNA:+.? ';

const inbound = (id: string, type: string): CompiledChannel => ({
  id,
  code: type.toUpperCase(),
  name: type,
  direction: 'in',
  type,
  settings: {} as CompiledChannel['settings'],
  timezone: 'UTC',
  archive: false,
});

const inboxKey = (channelId: string, name: string) => `t/${TENANT}/inbox/${channelId}/${name}`;

/** The S3 fixture for another key. */
function s3Event(key: string, bucket = BUCKET) {
  const event = structuredClone(s3Created);
  event.detail.object.key = key;
  event.detail.bucket.name = bucket;
  return event;
}

/** An MDN fixture of another detail type and key. */
function mdnEvent(detailType: string, key: string, extra: Record<string, string> = {}) {
  const event = structuredClone(mdnCompleted) as typeof mdnCompleted & { detail: object };
  event['detail-type'] = detailType;
  event.detail = { ...event.detail, ...extra };
  event.detail['s3-attributes']['file-key'] = key;
  return event;
}

async function setup(options: { failSink?: boolean } = {}) {
  const adapters: AdapterSet = createAdapters('memory', {});
  await adapters.configSnapshots.publish(TENANT, {
    tenantId: TENANT,
    version: 1,
    checksum: '',
    builtAt: '2026-12-26T00:00:00.000Z',
    alertRules: [],
    webhooks: [],
    routes: [],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [],
    partners: [],
    partnerGroups: [],
    channels: [
      inbound(S3_CHANNEL, 's3'),
      inbound(AS2_CHANNEL, 'as2'),
      inbound(SES_CHANNEL, 'ses-in'),
      inbound(SFTP_SERVER_CHANNEL, 'sftp-server'),
    ],
  });
  const server = new MemoryS3Server({ clock: adapters.clock });
  server.createBucket(BUCKET);
  const { log, lines } = recordingLog();
  const runs = createRunFunctions({
    adapters,
    channels: channelRegistry(),
    log,
    metrics: () => {},
  });
  const files: IncomingFile[] = [];
  const runIds: string[] = [];
  const sink: ReceiveSink = {
    receive(tenantId, channel, file, opts) {
      files.push(file);
      runIds.push(opts.runId);
      if (options.failSink === true) throw new Error('tracking unavailable');
      return runs.eventSink.receive(tenantId, channel, file, opts);
    },
  };
  const handle = createReceiveEventHandler({
    snapshots: createSnapshotLoader(adapters.configSnapshots),
    sink,
    inbox: server.factory({ region: 'us-east-1', forcePathStyle: true }),
    bucket: BUCKET,
    tracking: adapters.tracking,
    clock: adapters.clock,
    log,
  });
  const put = (key: string) => server.putObject(BUCKET, key, Buffer.from(BYTES));
  return { adapters, handle, files, lines, put, runIds };
}

/** No log line holds the key, the file name or the bytes. */
function expectNoPayload(lines: LogLine[], ...secrets: string[]) {
  const text = JSON.stringify(lines);
  for (const secret of [BYTES, ...secrets]) expect(text).not.toContain(secret);
}

describe('job-ingest S3 inbox events (WP-602c AC1)', () => {
  it.each([
    ['s3', S3_CHANNEL],
    ['sftp-server', SFTP_SERVER_CHANNEL],
  ])(
    'REQ-ARC-005 WP-602c AC1 an inbox object of an %s channel is received as exactly that file',
    async (_, channelId) => {
      const { adapters, handle, files, put } = await setup();
      const key = inboxKey(channelId, 'orders.edi');
      put(key);

      const result = await handle(s3Event(key));

      expect(result).toMatchObject({ outcome: 'received', duplicate: false });
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ remoteId: key, name: 'orders.edi' });
      const artifactId = result.outcome === 'received' ? result.artifactId : '';
      expect(await adapters.tracking.getArtifact(TENANT, artifactId)).toMatchObject({
        kind: 'file',
        direction: 'in',
        channelId,
        filename: 'orders.edi',
      });
    },
  );

  it('REQ-ARC-005 WP-602c AC1 a retry of the same event goes on in the same run and artifact', async () => {
    const { handle, put } = await setup();
    const key = inboxKey(S3_CHANNEL, 'orders.edi');
    put(key);
    const first = await handle(s3Event(key));
    const again = await handle(s3Event(key));
    expect(again).toEqual(first);
  });

  it('NFR-08 WP-602c AC1 each event gets its own run id, and a retry of one event keeps it', async () => {
    const { handle, put, runIds } = await setup();
    const key = inboxKey(S3_CHANNEL, 'orders.edi');
    put(key);
    const first = s3Event(key);
    const second = { ...s3Event(key), id: '27793124-05d4-b198-2fde-7ededc63b104' };
    await handle(first);
    await handle(structuredClone(first));
    await handle(second);
    const [a, retry, b] = runIds;
    expect(a).toBeDefined();
    expect(retry).toBe(a);
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
  });

  it.each([
    ['a key outside the inbox', `t/${TENANT}/in/2026-12-26/x`, 'key'],
    ['a deeper inbox key (AS2 status files)', inboxKey(AS2_CHANNEL, 'processed/x.json'), 'key'],
    ['an as2 inbox key (Q-134)', inboxKey(AS2_CHANNEL, 'invoice.edi'), 'channel-type'],
    ['a ses-in inbox key (Q-765)', inboxKey(SES_CHANNEL, 'message-1'), 'channel-type'],
  ])('Q-134 WP-602c AC1 %s is ignored without error', async (_, key, reason) => {
    const { handle, files, lines, put } = await setup();
    put(key);
    await expect(handle(s3Event(key))).resolves.toEqual({ outcome: 'ignored', reason });
    expect(files).toEqual([]);
    expectNoPayload(lines, key);
  });

  it('REQ-SEC-011 WP-602c AC1 an event for another bucket is ignored', async () => {
    const { handle, files } = await setup();
    const key = inboxKey(S3_CHANNEL, 'orders.edi');
    await expect(handle(s3Event(key, 'someone-else'))).resolves.toEqual({
      outcome: 'ignored',
      reason: 'bucket',
    });
    expect(files).toEqual([]);
  });
});

describe('job-ingest AS2 payload events (WP-602c AC2)', () => {
  it('Q-134 WP-602c AC2 a payload receive event is received with the AS2 ids in the file metadata', async () => {
    const { handle, files, put } = await setup();
    const key = inboxKey(AS2_CHANNEL, 'invoice.edi');
    put(key);

    const result = await handle(structuredClone(as2Payload));

    expect(result).toMatchObject({ outcome: 'received' });
    expect(files).toHaveLength(1);
    expect(files[0]?.remoteId).toBe(key);
    expect(files[0]?.meta).toMatchObject({
      as2From: 'BIGBOX',
      as2To: 'SPUR',
      as2MessageId: '<msg-1@bigbox>',
    });
  });

  it('Q-134 WP-602c AC2 a failed payload receive is not received', async () => {
    const { handle, files } = await setup();
    const event = structuredClone(as2Payload);
    event.detail['status-code'] = 'FAILED';
    await expect(handle(event)).resolves.toMatchObject({ outcome: 'ignored' });
    expect(files).toEqual([]);
  });
});

describe('job-ingest AS2 MDN events (WP-602c AC3)', () => {
  const datedKey = `t/${TENANT}/out/2026/12/26/${OUT_FILE}`;
  const copyKey = `t/${TENANT}/out/2026/12/26/as2/${OUT_FILE}/invoice.edi`;

  async function withOutboundFile() {
    const s = await setup();
    await s.adapters.tracking.createArtifact(TENANT, {
      id: OUT_FILE,
      kind: 'file',
      direction: 'out',
      stage: 'sent',
      runId: '01900000-0000-7000-8000-000000000002',
    });
    return s;
  }

  it.each([
    ['AS2 MDN Receive Completed', datedKey, 'info', 'AS2_MDN'],
    ['AS2 MDN Receive Completed', copyKey, 'info', 'AS2_MDN'],
    ['AS2 MDN Receive Failed', datedKey, 'error', 'CHANNEL_REJECTED'],
    ['AS2 Payload Send Failed', copyKey, 'error', 'CHANNEL_REJECTED'],
  ])(
    'REQ-CH-010 Q-053 Q-264 WP-602c AC3 %s for %s is appended on the outbound file',
    async (detailType, key, level, code) => {
      const { adapters, handle } = await withOutboundFile();
      const extra: Record<string, string> =
        detailType === 'AS2 MDN Receive Completed' ? {} : { 'failure-code': 'X' };

      await expect(handle(mdnEvent(detailType, `/${key}`, extra))).resolves.toEqual({
        outcome: 'recorded',
      });

      const events = await adapters.tracking.listEvents(TENANT, OUT_FILE, { limit: 10 });
      expect(events.items).toContainEqual(expect.objectContaining({ level, code }));
    },
  );

  it('Q-053 WP-602c AC3 a repeat of the same MDN event appends nothing', async () => {
    const { adapters, handle } = await withOutboundFile();
    await handle(mdnEvent('AS2 MDN Receive Completed', datedKey));
    await expect(handle(mdnEvent('AS2 MDN Receive Completed', datedKey))).resolves.toEqual({
      outcome: 'duplicate',
    });
    const events = await adapters.tracking.listEvents(TENANT, OUT_FILE, { limit: 10 });
    expect(events.items.filter((e) => e.code === 'AS2_MDN')).toHaveLength(1);
  });
});

describe('job-ingest unknown events and failures (WP-602c AC4)', () => {
  const secretName = 'acme-secret-orders.edi';
  const secretKey = inboxKey(S3_CHANNEL, secretName);
  it.each([
    ['an S3 Object Deleted event', { ...s3Event(secretKey), 'detail-type': 'Object Deleted' }],
    [
      'an unknown Transfer Family detail type',
      {
        ...structuredClone(as2Payload),
        'detail-type': 'AS2 Something New',
        detail: { ...structuredClone(as2Payload).detail, 'file-key': secretKey, body: BYTES },
      },
    ],
    [
      'another source',
      { id: 'e-1', source: 'aws.ec2', 'detail-type': 'X', detail: { key: secretKey, body: BYTES } },
    ],
    ['an SQS batch', { Records: [{ body: BYTES, key: secretKey }] }],
    ['not an object', `${BYTES}${secretKey}`],
  ])(
    'REQ-CON-008 WP-602c AC4 %s is dropped with a log line without payload content',
    async (_, event) => {
      const { handle, files, lines } = await setup();
      await expect(handle(event)).resolves.toMatchObject({ outcome: 'ignored' });
      expect(files).toEqual([]);
      expect(lines).toContainEqual(expect.objectContaining({ message: 'receive_event.ignored' }));
      expectNoPayload(lines, secretKey, secretName, 'invoice.edi', '<msg-1@bigbox>');
    },
  );

  it('NFR-08 WP-602c AC4 a receive failure rejects, so the invocation is retried', async () => {
    const { handle, put } = await setup({ failSink: true });
    const key = inboxKey(S3_CHANNEL, 'orders.edi');
    put(key);
    await expect(handle(s3Event(key))).rejects.toThrow('tracking unavailable');
  });

  it('NFR-08 WP-602c AC4 a missing inbox object rejects', async () => {
    const { handle } = await setup();
    await expect(handle(s3Event(inboxKey(S3_CHANNEL, 'gone.edi')))).rejects.toThrow();
  });

  it('NFR-08 WP-602c AC4 an inbox key of an unknown channel rejects', async () => {
    const { handle, put } = await setup();
    const key = inboxKey('01900000-0000-7000-8000-0000000000cf', 'orders.edi');
    put(key);
    await expect(handle(s3Event(key))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('NFR-08 WP-602c AC4 a malformed S3 event rejects', async () => {
    const { handle } = await setup();
    const event = s3Event('x') as { detail: Record<string, unknown> };
    delete event.detail.object;
    await expect(handle(event)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});

describe('the inbox client (Q-704)', () => {
  const setupReader = () => {
    const server = new MemoryS3Server({ clock: createAdapters('memory', {}).clock });
    server.createBucket(BUCKET);
    server.putObject(BUCKET, inboxKey(S3_CHANNEL, 'a'), Buffer.from(BYTES));
    return inboxReader(server.factory({ region: 'us-east-1', forcePathStyle: true }), BUCKET);
  };

  it('Q-704 WP-602c reads an inbox object of the payload bucket', async () => {
    await expect(setupReader().get(BUCKET, inboxKey(S3_CHANNEL, 'a'))).resolves.toBeDefined();
  });

  it.each([
    ['a config object', `t/${TENANT}/config/1.json.zst`],
    ['a received copy', `t/${TENANT}/in/2026-12-26/x`],
    ['a key deeper than the inbox', inboxKey(S3_CHANNEL, 'processed/x.json')],
    ['the inbox folder itself', `t/${TENANT}/inbox/${S3_CHANNEL}/`],
    ['a channel folder without a file', `t/${TENANT}/inbox/${S3_CHANNEL}`],
    ['a look-alike folder', `t/${TENANT}/inboxes/${S3_CHANNEL}/a`],
    ['a key outside t/', `inbox/${S3_CHANNEL}/a`],
  ])('Q-704 WP-602c get refuses %s', (_, key) => {
    expect(() => setupReader().get(BUCKET, key)).toThrow('inbox');
  });

  it('Q-704 WP-602c get refuses another bucket', () => {
    expect(() => setupReader().get('other', inboxKey(S3_CHANNEL, 'a'))).toThrow('inbox');
  });

  it('Q-704 REQ-SEC-011 WP-602c every operation other than get is refused', () => {
    const client = setupReader();
    const key = inboxKey(S3_CHANNEL, 'a');
    const calls: [string, () => unknown][] = [
      ['list', () => client.list(BUCKET, `t/${TENANT}/inbox/${S3_CHANNEL}/`)],
      ['put', () => client.put(BUCKET, key, Readable.from([Buffer.from(BYTES)]), 8)],
      ['copy', () => client.copy(BUCKET, key, inboxKey(S3_CHANNEL, 'b'))],
      ['delete', () => client.delete(BUCKET, key)],
      ['head', () => client.head(BUCKET, key)],
      ['headBucket', () => client.headBucket(BUCKET)],
    ];
    for (const [name, call] of calls) expect(call, name).toThrow('inbox');
  });
});
