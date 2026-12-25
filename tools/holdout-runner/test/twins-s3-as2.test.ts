import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TestClock } from '@spur/adapters-local';
import { MemoryS3Server } from '@spur/channels/testing';
import { describe, expect, it } from 'vitest';
import { createAs2Driver } from '../src/local/twins/as2.ts';
import type { TwinChannel } from '../src/local/twins/driver.ts';
import { defaultTwinDrivers, localTwinDrivers } from '../src/local/twins/index.ts';
import { createS3Driver, type S3TwinStack } from '../src/local/twins/s3.ts';
import { SetupError } from '../src/target.ts';
import { tempRoot } from './helpers.ts';
import { stubSend } from './twin-stubs.ts';

const ENDPOINT = 'http://s3.twin.example:7070';
const STACK: S3TwinStack = {
  credentials: { accessKeyId: 'stack-key', secretAccessKey: 'stack-secret' },
};
const BUCKET = 'partner-bucket';
const CONNECTOR = 'c-0123456789abcdef0';

function s3Server(): MemoryS3Server {
  const server = new MemoryS3Server({
    clock: new TestClock(new Date('2026-12-24T00:00:00Z')),
    accessKeyId: STACK.credentials.accessKeyId,
    secretAccessKey: STACK.credentials.secretAccessKey,
  });
  server.createBucket(BUCKET);
  return server;
}

const s3Channel = (over: Partial<TwinChannel> = {}, settings = {}): TwinChannel => ({
  id: 'c1',
  code: 'bucket-in',
  direction: 'in',
  type: 's3',
  settings: { bucket: BUCKET, endpoint: ENDPOINT, prefix: 'in', keyPrefix: 'out/', ...settings },
  ...over,
});

const as2In = (id = '0190a8f0-0000-7000-8000-0000000000a1'): TwinChannel => ({
  id,
  code: 'as2-in',
  direction: 'in',
  type: 'as2',
  settings: {
    agreementId: 'a-0123456789abcdef0',
    serverId: 's-0123456789abcdef0',
    localProfileId: 'p-0123456789abcdef0',
    partnerProfileId: 'p-0123456789abcdef1',
  },
});

const as2Out = (code = 'as2-out', connectorId = CONNECTOR): TwinChannel => ({
  id: `${code}-id`,
  code,
  direction: 'out',
  type: 'as2',
  settings: {
    connectorId,
    localProfileId: 'p-0123456789abcdef0',
    partnerProfileId: 'p-0123456789abcdef1',
  },
});

async function failure(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SetupError);
  return (error as Error).message;
}

describe('twin driver registry (WP-314c)', () => {
  it('WP-314c the local target drives s3 and as2 when their twins are configured', () => {
    expect(Object.keys(localTwinDrivers({})).sort()).toEqual(
      Object.keys(defaultTwinDrivers).sort(),
    );
    const drivers = localTwinDrivers({
      s3: { clientFactory: s3Server().factory, stack: STACK },
      as2: { stubRoot: '/tmp/as2' },
    });
    expect(Object.keys(drivers).sort()).toEqual(['as2', 'ftp', 'ftps', 'localdir', 's3', 'sftp']);
    for (const type of ['s3', 'as2']) {
      expect(drivers[type]?.().needsSecret).toBe(false);
    }
  });
});

describe('s3 twin (WP-314c)', () => {
  it('REQ-CH-002 AC1 drop puts <prefix><name> in the bucket with the stack credentials, and list reads the outbound prefix without temporary keys', async () => {
    const server = s3Server();
    const driver = createS3Driver({ clientFactory: server.factory, stack: STACK });
    const inbound = s3Channel();
    const outbound = s3Channel({ code: 'bucket-out', direction: 'out' });
    await driver.prepare(inbound, {});
    await driver.prepare(outbound, {});
    await driver.drop(inbound, {}, 'orders.edi', Buffer.from('payload'));
    expect(Buffer.from(server.readObject(BUCKET, 'in/orders.edi') ?? []).toString()).toBe(
      'payload',
    );
    // Credentials come from the local stack, the bundle carries none; the endpoint is the
    // channel's, and path style and region default as the worker's s3 adapter does.
    expect(server.configs.every((c) => c.credentials?.accessKeyId === 'stack-key')).toBe(true);
    expect(server.configs[0]).toMatchObject({
      endpoint: ENDPOINT,
      forcePathStyle: true,
      region: 'us-east-1',
    });

    server.putObject(BUCKET, 'out/order-1.json', Buffer.from('{}'));
    server.putObject(BUCKET, 'out/.order-2.json.spur-tmp', Buffer.from('partial'));
    server.putObject(BUCKET, 'out/deeper/x.json', Buffer.from('{}'));
    expect((await driver.list(outbound, {})).map((f) => [f.name, String(f.bytes)])).toEqual([
      ['order-1.json', '{}'],
    ]);
    expect(server.log.some((o) => o.op === 'get' && o.key.includes('spur-tmp'))).toBe(false);

    // Clean removes what the scenario left under each prefix, temporary keys included.
    await driver.clean(outbound, {});
    await driver.clean(inbound, {});
    expect(server.keys(BUCKET)).toEqual(['out/deeper/x.json']);
    await driver.close();
  });

  it('WP-314c claim key is s3://<bucket>/<prefix>; the channel endpoint and region are used', async () => {
    const server = s3Server();
    const driver = createS3Driver({ clientFactory: server.factory, stack: STACK });
    expect(driver.claimKey(s3Channel())).toBe(`s3://${BUCKET}/in/`);
    expect(driver.claimKey(s3Channel({ direction: 'out' }))).toBe(`s3://${BUCKET}/out/`);
    expect(driver.claimKey(s3Channel({}, { prefix: undefined }))).toBe(`s3://${BUCKET}/`);
    await driver.prepare(
      s3Channel({}, { endpoint: 'http://other.example:9000', region: 'eu-west-1' }),
      {},
    );
    expect(server.configs.at(-1)).toMatchObject({
      endpoint: 'http://other.example:9000',
      region: 'eu-west-1',
      forcePathStyle: true,
    });
  });

  it('WP-314c a prefix that holds a file, invalid settings or a missing bucket fail the setup without naming the bucket', async () => {
    const server = s3Server();
    server.putObject(BUCKET, 'in/left-over.edi', Buffer.from('x'));
    const driver = createS3Driver({ clientFactory: server.factory, stack: STACK });
    expect(await failure(driver.prepare(s3Channel(), {}))).toBe(
      'channel bucket-in: the twin location is not empty',
    );
    const invalid = await failure(driver.prepare(s3Channel({}, { bucket: 1 }), {}));
    expect(invalid).toBe('channel bucket-in: the s3 twin settings are invalid');
    // Without an endpoint the worker would go to AWS: the twin refuses rather than guess.
    expect(await failure(driver.prepare(s3Channel({}, { endpoint: undefined }), {}))).toBe(
      'channel bucket-in: the s3 twin needs the channel endpoint of the local S3 server',
    );
    expect(() => driver.claimKey(s3Channel({}, { endpoint: undefined }))).toThrow(SetupError);
    await expect(driver.prepare(s3Channel({}, { bucket: 'no-such-bucket' }), {})).rejects.toThrow();
    expect(invalid).not.toContain(BUCKET);
  });
});

describe('as2 twin (WP-314c)', () => {
  it('REQ-CH-010 AC2 drop writes aside and renames into the stub inbox of the channel id', async () => {
    const root = await tempRoot();
    const driver = createAs2Driver({ stubRoot: root });
    const channel = as2In();
    await driver.prepare(channel, {});
    await driver.drop(channel, {}, 'po.x12', Buffer.from('ISA*00'));
    const inbox = join(root, 'inbox', channel.id);
    expect(await readdir(inbox)).toEqual(['po.x12']);
    expect(String(await readFile(join(inbox, 'po.x12')))).toBe('ISA*00');
    await driver.clean(channel, {});
    await expect(readdir(inbox)).rejects.toThrow();
  });

  it('AC3 list returns each sent file under its own name and never manifest.json; a file sent twice is listed twice', async () => {
    const root = await tempRoot();
    const driver = createAs2Driver({ stubRoot: root });
    const channel = as2Out();
    await driver.prepare(channel, {});
    await stubSend(root, CONNECTOR, 'T1', 'order.x12', 'one');
    await stubSend(root, CONNECTOR, 'T2', 'order.x12', 'one');
    await stubSend(root, CONNECTOR, 'T3', 'ack.997', 'ack');
    // A send in progress: no manifest yet, so its file may be partial.
    await stubSend(root, CONNECTOR, 'T4', 'late.x12', 'par', { manifest: false });
    const files = await driver.list(channel, {});
    expect(files.map((f) => [f.name, String(f.bytes)])).toEqual([
      ['order.x12', 'one'],
      ['order.x12', 'one'],
      ['ack.997', 'ack'],
    ]);
    expect(files.some((f) => f.name === 'manifest.json')).toBe(false);
  });

  it("AC4 claim key is as2://<connectorId>; the outbox transfers before prepare are not the scenario's and are kept", async () => {
    const root = await tempRoot();
    const driver = createAs2Driver({ stubRoot: root });
    const channel = as2Out();
    expect(driver.claimKey(channel)).toBe(`as2://${CONNECTOR}`);
    // Two tenants' inbound channels have different ids, so different inboxes and claims.
    expect(driver.claimKey(as2In('id-1'))).not.toBe(driver.claimKey(as2In('id-2')));
    await stubSend(root, CONNECTOR, 'OLD', 'old.x12', 'old');
    await driver.prepare(channel, {});
    expect(await driver.list(channel, {})).toEqual([]);
    await stubSend(root, CONNECTOR, 'NEW', 'new.x12', 'new');
    expect((await driver.list(channel, {})).map((f) => f.name)).toEqual(['new.x12']);
    await driver.clean(channel, {});
    expect(await readdir(join(root, 'outbox', CONNECTOR))).toEqual(['OLD']);
  });

  it("AC4 one tenant's stub inbox is never read through another tenant's channel", async () => {
    const root = await tempRoot();
    const driver = createAs2Driver({ stubRoot: root });
    const mine = as2In('0190a8f0-0000-7000-8000-0000000000a1');
    const theirs = as2In('0190a8f0-0000-7000-8000-0000000000a2');
    await driver.prepare(mine, {});
    await driver.prepare(theirs, {});
    await driver.drop(theirs, {}, 'po.x12', Buffer.from('theirs'));
    expect(await driver.list(mine, {})).toEqual([]);
    expect(await readdir(join(root, 'inbox', mine.id))).toEqual([]);
    await driver.drop(mine, {}, 'po.x12', Buffer.from('mine'));
    expect((await driver.list(mine, {})).map((f) => String(f.bytes))).toEqual(['mine']);
  });

  it('WP-314c an outbound channel without a valid connector id fails the setup', async () => {
    const driver = createAs2Driver({ stubRoot: await tempRoot() });
    const channel = { ...as2Out(), settings: { connectorId: '../escape' } };
    expect(() => driver.claimKey(channel)).toThrow(
      'channel as2-out: the as2 twin settings are invalid',
    );
  });
});
