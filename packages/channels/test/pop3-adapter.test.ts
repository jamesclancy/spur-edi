import { afterEach, describe, expect, it } from 'vitest';
import { createPop3InboundAdapter } from '../src/pop3/adapter.ts';
import { OFF } from './helpers.ts';
import { mailWithAttachments, NO_ATTACHMENTS } from './mail-fixtures.ts';
import { mailPollHarness, serialized } from './mail-helpers.ts';
import { type Pop3Stub, startPop3Stub } from './pop3-stub.ts';
import { testCertificate } from './tls-cert.ts';

const SECRET = 'pop3-secret-value-123';
const BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);
const BODY_MARKER = 'Body text that is never a file.';

let stub: Pop3Stub;
afterEach(async () => {
  await stub.close();
});

async function setup() {
  stub = await startPop3Stub({ security: 'tls', password: SECRET });
  const settings = {
    host: '127.0.0.1',
    port: stub.port,
    security: 'tls',
    caCertificate: testCertificate().cert,
    timeoutMs: 2_000,
  };
  const h = mailPollHarness(createPop3InboundAdapter(OFF), { username: 'spur', password: SECRET });
  return { h, settings };
}

describe('pop3 adapter against the scripted server (WP-406)', () => {
  it('REQ-CH-002 one attachment yields one file; delete runs DELE and QUIT only after the store', async () => {
    const { h, settings } = await setup();
    stub.messages.set('m1', mailWithAttachments([{ filename: 'order.edi', bytes: BYTES }]));
    h.sink.failNext = new Error('store failed');
    const failed = await h.poll({ ...settings, postAction: 'delete' });
    expect(failed).toMatchObject({ received: 0, failed: 1 });
    expect([...stub.messages.keys()]).toEqual(['m1']);
    expect(stub.commands.filter((c) => c.startsWith('DELE'))).toEqual([]);

    const result = await h.poll({ ...settings, postAction: 'delete' });
    expect(result).toMatchObject({ status: 'ran', received: 1, failed: 0 });
    expect(await h.received()).toEqual([{ name: 'order.edi', bytes: BYTES }]);
    expect([...stub.messages.keys()]).toEqual([]);
    const commands = stub.commands.slice(stub.commands.indexOf('DELE 1'));
    expect(commands).toEqual(['DELE 1', 'QUIT']);
  });

  it('REQ-CH-002 leave does not fetch the message again on the next poll', async () => {
    const { h, settings } = await setup();
    stub.messages.set('m1', mailWithAttachments([{ filename: 'a.edi', bytes: BYTES }]));
    expect(await h.poll({ ...settings, postAction: 'leave' })).toMatchObject({ received: 1 });
    const retrs = stub.commands.filter((c) => c.startsWith('RETR')).length;
    const second = await h.poll({ ...settings, postAction: 'leave' });
    expect(second).toMatchObject({ received: 0, skipped: { remembered: 1 } });
    expect(stub.commands.filter((c) => c.startsWith('RETR')).length).toBe(retrs);
    expect([...stub.messages.keys()]).toEqual(['m1']);
  });

  it('REQ-CH-002 a message without attachments is skipped, remembered and counted', async () => {
    const { h, settings } = await setup();
    stub.messages.set('m1', NO_ATTACHMENTS);
    const first = await h.poll({ ...settings, postAction: 'delete' });
    expect(first).toMatchObject({ received: 0, failed: 0, skipped: { empty: 1 } });
    const second = await h.poll({ ...settings, postAction: 'delete' });
    expect(second).toMatchObject({ received: 0, skipped: { empty: 0, remembered: 1 } });
    expect([...stub.messages.keys()]).toEqual(['m1']);
    expect(serialized(h.logger.lines)).not.toContain('Just text');
  });

  it('REQ-CON-003 a message over maxMessageBytes fails with CHANNEL_REJECTED and stays', async () => {
    const { h, settings } = await setup();
    stub.messages.set(
      'm1',
      mailWithAttachments([{ filename: 'big.edi', bytes: new Uint8Array(4096) }]),
    );
    const result = await h.poll({ ...settings, postAction: 'delete', maxMessageBytes: 1024 });
    expect(result).toMatchObject({ received: 0, failed: 1, errorCode: 'CHANNEL_REJECTED' });
    expect([...stub.messages.keys()]).toEqual(['m1']);
  });

  it('REQ-CH-005 test connection succeeds; wrong credentials give CHANNEL_AUTH (REQ-CH-004)', async () => {
    const { h, settings } = await setup();
    expect(await h.test(settings)).toMatchObject({ ok: true, errorCode: null });
    const wrong = await h.test(settings, { username: 'spur', password: 'not-the-secret' });
    expect(wrong).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    const poll = await h.poll({ ...settings, port: stub.port });
    expect(poll.errorCode).toBeUndefined();
    expect(serialized(h.logger.lines, wrong)).not.toContain(SECRET);
    expect(serialized(h.logger.lines, wrong)).not.toContain('not-the-secret');
  });

  it('REQ-CON-008 logs carry no secret, body or attachment bytes', async () => {
    const { h, settings } = await setup();
    const marker = 'ATTACHMENT-CONTENT-MARKER';
    stub.messages.set(
      'm1',
      mailWithAttachments([{ filename: 'x.edi', bytes: Buffer.from(marker) }]),
    );
    h.sink.failNext = new Error(`sink failed ${marker}`);
    await h.poll({ ...settings, postAction: 'delete' });
    await h.poll({ ...settings, postAction: 'delete' });
    const logs = serialized(h.logger.lines);
    expect(logs).not.toContain(SECRET);
    expect(logs).not.toContain(BODY_MARKER);
    expect(logs).not.toContain(marker);
    expect(logs).not.toContain(Buffer.from(marker).toString('base64'));
  });
});
