import { TestClock } from '@spur/adapters-local';
import { MemoryS3Server } from '@spur/channels/testing';
import { describe, expect, it } from 'vitest';
import { agreementLock, createAwsAs2Driver } from '../src/aws/as2.ts';
import { type AwsTargetConfig, parseTargetConfig } from '../src/aws/config.ts';
import { createAs2Driver } from '../src/local/twins/as2.ts';
import type { TwinChannel } from '../src/local/twins/driver.ts';
import { SetupError } from '../src/target.ts';
import { AS2, AS2_BASE, fakeTransfer } from './as2-stubs.ts';

// WP-608h AC1 and AC2: the `as2` twin of `--target aws` with a fake Transfer Family helper and
// a memory S3 server for the drop and received buckets.

const TENANT = '0190a8f0-0000-7000-8000-0000000000aa';
const base = AS2_BASE;
const CONFIG = parseTargetConfig(JSON.stringify({ ...base, twins: { as2: AS2 } }));
const as2Config = CONFIG.twins.as2 as NonNullable<AwsTargetConfig['twins']['as2']>;

const inbound: TwinChannel = {
  id: '0190a8f0-0000-7000-8000-0000000000c1',
  code: 'as2-in',
  direction: 'in',
  type: 'as2',
  settings: {},
};
const outbound: TwinChannel = { ...inbound, id: 'c-out', code: 'as2-out', direction: 'out' };

function setupDriver(scenario = 'orders-as2-1a2b3c4d') {
  const s3 = new MemoryS3Server({ clock: new TestClock('2026-12-27T10:00:00.000Z') });
  for (const b of [AS2.dropBucket, AS2.receivedBucket]) s3.createBucket(b);
  const transfer = fakeTransfer();
  const lock = agreementLock();
  const driver = createAwsAs2Driver(
    { config: as2Config, transfer, clientFactory: s3.factory, lock },
    { scenario, tenantId: TENANT },
  );
  return { s3, transfer, driver, lock };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe('WP-608h as2 twin on target aws', () => {
  it('WP-608h AC1 REQ-CH-010 Q-884 setup makes one agreement whose base directory is the channel inbox of the scenario tenant; its id is {twin.agreementId}', async () => {
    const { transfer, driver } = setupDriver();
    expect(driver.tokens?.(inbound)).toEqual({ serverId: AS2.serverId });
    await driver.setup?.([inbound, outbound]);
    expect([...transfer.agreements.values()]).toEqual([
      {
        serverId: AS2.serverId,
        localProfileId: AS2.localProfileId,
        partnerProfileId: AS2.partnerProfileId,
        baseDirectory: `/${AS2.inboxBucket}/t/${TENANT}/inbox/${inbound.id}`,
        accessRole: AS2.accessRoleArn,
        description: 'spur-holdout orders-as2-1a2b3c4d',
      },
    ]);
    const [id] = transfer.agreements.keys();
    expect(driver.tokens?.(inbound)).toEqual({ serverId: AS2.serverId, agreementId: id });
    expect(driver.tokens?.(outbound)).toEqual({ connectorId: AS2.spurConnectorId });
    expect(await driver.release?.()).toEqual([]);
    expect(transfer.agreements.size).toBe(0);
    // Asked again (close after a clean-up): the first answer, no second delete.
    expect(await driver.release?.()).toEqual([]);
    expect(transfer.deletes).toBe(1);
  });

  it('WP-608h AC1 a drop puts one object under the scenario drop prefix and starts one transfer on the partner connector with that path', async () => {
    const { s3, transfer, driver } = setupDriver();
    await driver.setup?.([inbound]);
    await driver.prepare(inbound, {});
    await driver.drop(inbound, {}, 'po.x12', bytes('ISA*00'));
    const key = 'drop/orders-as2-1a2b3c4d/po.x12';
    expect(s3.keys(AS2.dropBucket)).toEqual([key]);
    expect(new TextDecoder().decode(s3.readObject(AS2.dropBucket, key))).toBe('ISA*00');
    expect(transfer.transfers).toEqual([
      { connectorId: AS2.partnerConnectorId, paths: [`/${AS2.dropBucket}/${key}`] },
    ]);
    // Clean-up removes the scenario's drop keys only.
    s3.putObject(AS2.dropBucket, 'drop/other-scenario/po.x12', bytes('x'));
    await driver.clean(inbound, {});
    expect(s3.keys(AS2.dropBucket)).toEqual(['drop/other-scenario/po.x12']);
  });

  it('WP-608h AC1 Q-883 an agreement that cannot be deleted after two tries is reported by count only', async () => {
    const { transfer, driver } = setupDriver();
    await driver.setup?.([inbound]);
    transfer.failing.delete = true;
    const left = await driver.release?.();
    expect(left).toEqual(['1 as2 agreement not deleted']);
    expect(transfer.deletes).toBe(2);
    expect(JSON.stringify(left)).not.toMatch(/a-0|s-0/);
  });

  it('WP-608h AC1 a refused agreement fails the setup naming the channel only; a second inbound as2 channel is refused', async () => {
    const { transfer, driver } = setupDriver();
    transfer.failing.create = true;
    const error = await driver.setup?.([inbound]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SetupError);
    expect((error as Error).message).toBe('channel as2-in: making the as2 agreement failed');
    const other = setupDriver().driver;
    await expect(other.setup?.([inbound, { ...inbound, code: 'as2-in-2' }])).rejects.toThrow(
      'channel as2-in-2: one inbound as2 channel per scenario on target aws',
    );
    // A drop without an agreement is refused before anything is written.
    await expect(other.drop(inbound, {}, 'po.x12', bytes('x'))).rejects.toThrow(
      'channel as2-in: the channel has no as2 agreement on target aws',
    );
  });

  it('WP-608h SPEC-Q-907 scenarios with an inbound as2 channel hold the agreement one at a time', async () => {
    const lock = agreementLock();
    const s3 = new MemoryS3Server({ clock: new TestClock('2026-12-27T10:00:00.000Z') });
    const transfer = fakeTransfer();
    const make = (scenario: string) =>
      createAwsAs2Driver(
        { config: as2Config, transfer, clientFactory: s3.factory, lock },
        { scenario, tenantId: TENANT },
      );
    const first = make('a-1');
    const second = make('b-2');
    await first.setup?.([inbound]);
    let secondDone = false;
    const pending = second.setup?.([inbound]).then(() => {
      secondDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondDone).toBe(false);
    expect(transfer.agreements.size).toBe(1);
    await first.release?.();
    await pending;
    expect(secondDone).toBe(true);
    expect(transfer.agreements.size).toBe(1);
    await second.close();
    expect(transfer.agreements.size).toBe(0);
  });

  it('WP-608h review of #383 a wait for the agreement fails when its signal aborts, and the slot still passes on', async () => {
    const lock = agreementLock();
    const first = await lock();
    const interrupt = new AbortController();
    const waiting = lock(interrupt.signal);
    interrupt.abort();
    await expect(waiting).rejects.toThrow('the run was interrupted before the scenario started');
    await expect(lock(interrupt.signal)).rejects.toThrow('interrupted');
    first();
    const next = await lock();
    next();
  });

  it('WP-608h AC2 outbound reads return only files the partner twin received during the scenario, never MDN or manifest files, and clean-up removes those only', async () => {
    const { s3, driver } = setupDriver();
    const put = (key: string, text = key) => s3.putObject(AS2.receivedBucket, key, bytes(text));
    // Another scenario's file, there before this one prepared.
    put('received/older-scenario.xml');
    expect(driver.claimKey(outbound, {})).not.toContain('orders-as2');
    await driver.prepare(outbound, {});
    put('received/order-1.xml', '<order/>');
    put('received/order-1.xml.mdn');
    put('received/manifest.json');
    put('received/.order-2.xml.spur-tmp');
    put('received/processed/order-1.xml.json');
    put('elsewhere/order-3.xml');
    const files = await driver.list(outbound, {});
    expect(files.map((f) => [f.name, new TextDecoder().decode(f.bytes)])).toEqual([
      ['order-1.xml', '<order/>'],
    ]);
    await driver.clean(outbound, {});
    expect(s3.keys(AS2.receivedBucket)).toEqual([
      'elsewhere/order-3.xml',
      'received/.order-2.xml.spur-tmp',
      'received/manifest.json',
      'received/older-scenario.xml',
      'received/order-1.xml.mdn',
      'received/processed/order-1.xml.json',
    ]);
    // The inbox is Spur's, not the twin's: it is never read.
    await expect(driver.list(inbound, {})).rejects.toThrow('channel as2-in:');
  });
});

describe('WP-608h twins.as2 in the target config', () => {
  it('WP-608h deliverable 2 Q-690 the as2 twin is checked: ids by shape, no production bucket or role, no secret', () => {
    const parse = (as2: Record<string, unknown>) =>
      parseTargetConfig(JSON.stringify({ ...base, twins: { as2 } }));
    expect(parse(AS2).twins.as2).toEqual(AS2);
    expect(parse({ ...AS2, dropPrefix: undefined }).twins.as2?.dropPrefix).toBe('');
    expect(() => parse({ ...AS2, serverId: 'srv-1' })).toThrow('twins.as2.serverId');
    expect(() => parse({ ...AS2, dropBucket: 'spur-prod-as2-drop' })).toThrow(
      'twins.as2.dropBucket: names a production bucket',
    );
    expect(() =>
      parse({ ...AS2, accessRoleArn: 'arn:aws:iam::123456789012:role/spur-prod-transfer-access' }),
    ).toThrow('twins.as2.accessRoleArn: names a production role');
    for (const field of ['inboxBucket', 'dropBucket', 'receivedBucket']) {
      expect(() => parse({ ...AS2, [field]: 'spur-prod-as2' }), field).toThrow(
        `twins.as2.${field}: names a production bucket`,
      );
      expect(() => parse({ ...AS2, [field]: 'acme.spur-production.x' }), field).toThrow(
        `twins.as2.${field}: names a production bucket`,
      );
    }
    expect(() => parse({ ...AS2, receivedPrefix: '../x/' })).toThrow('twins.as2.receivedPrefix');
    expect(() => parse({ ...AS2, password: 'x' })).toThrow('twins.as2: password not allowed');
  });
});

describe('WP-608h as2 tokens on target local', () => {
  it('WP-608h CR-065 section 1 Q-520 on the local stub the as2 ids are the bundle own, by direction', () => {
    const driver = createAs2Driver({ stubRoot: '/nonexistent-stub-root' });
    const ids = {
      connectorId: 'c-0123456789abcdef9',
      serverId: 's-0123456789abcdef9',
      agreementId: 'a-0123456789abcdef9',
    };
    expect(driver.tokens?.({ ...outbound, settings: ids })).toEqual({
      connectorId: ids.connectorId,
    });
    expect(driver.tokens?.({ ...inbound, settings: ids })).toEqual({
      serverId: ids.serverId,
      agreementId: ids.agreementId,
    });
    expect(driver.tokens?.({ ...inbound, settings: {} })).toEqual({});
  });
});
