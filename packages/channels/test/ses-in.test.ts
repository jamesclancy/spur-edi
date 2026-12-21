import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMailMessage } from '../src/mail/mime.ts';
import { createSesInInboundAdapter } from '../src/ses-in/adapter.ts';
import { describeInboundChannel, MemoryS3Server } from '../testing/index.ts';
import { mailWithAttachments } from './mail-fixtures.ts';
import { mailPollHarness } from './mail-helpers.ts';

const BYTES = Uint8Array.from({ length: 128 }, (_, i) => i * 2);
const folders: string[] = [];
const tempFolder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'spur-ses-in-'));
  folders.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A raw message as SES stores it, with one attachment named `name`. */
const raw = (name: string, bytes: Uint8Array, from = 'orders@partner.example') =>
  mailWithAttachments([{ filename: name, bytes }], { from, date: new Date().toUTCString() });

// Section 11 twin for `ses-in`: a folder of raw messages (GreenMail plus folder).
describeInboundChannel('ses-in (folder twin)', async () => {
  const folder = tempFolder();
  const clock = new TestClock(new Date(Date.now() + 5_000));
  const write = (name: string, bytes: Uint8Array) =>
    writeFileSync(join(folder, `${name}.eml`), raw(name, bytes));
  return {
    adapter: createSesInInboundAdapter({ allowFolder: true }),
    settings: { folder },
    secrets: {},
    moveTo: 'unused',
    supportsMove: false,
    remote: {
      put: async (name, bytes) => write(name, bytes),
      async append(name, bytes) {
        const old = await parseMailMessage(readFileSync(join(folder, `${name}.eml`)));
        const before = old.attachments[0]?.content ?? Buffer.alloc(0);
        write(name, Buffer.concat([before, bytes]));
      },
      names: async () => readdirSync(folder).map((n) => n.replace(/\.eml$/, '')),
      movedNames: async () => [],
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
});

describe('ses-in (WP-406)', () => {
  it('REQ-CH-002 a raw message file with an attachment yields that attachment', async () => {
    const folder = tempFolder();
    writeFileSync(join(folder, 'msg-1'), raw('orders.edi', BYTES));
    const h = mailPollHarness(createSesInInboundAdapter({ allowFolder: true }), {});
    const result = await h.poll({ folder, postAction: 'delete' });
    expect(result).toMatchObject({ received: 1, failed: 0 });
    expect(await h.received()).toEqual([{ name: 'orders.edi', bytes: BYTES }]);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('REQ-CH-002 a message from a sender outside the allowed list is skipped', async () => {
    const folder = tempFolder();
    writeFileSync(join(folder, 'msg-1'), raw('a.edi', BYTES, 'Mallory <mallory@evil.example>'));
    writeFileSync(join(folder, 'msg-2'), raw('b.edi', BYTES, 'orders@PARTNER.example'));
    const h = mailPollHarness(createSesInInboundAdapter({ allowFolder: true }), {});
    const settings = { folder, postAction: 'delete', allowedSenders: ['@partner.example'] };
    const result = await h.poll(settings);
    expect(result).toMatchObject({ received: 1, skipped: { sender: 1 } });
    expect(h.sink.received.map((r) => r.filename)).toEqual(['b.edi']);
    expect(readdirSync(folder)).toEqual(['msg-1']);
    const again = await h.poll(settings);
    expect(again).toMatchObject({ received: 0, skipped: { sender: 0, remembered: 1 } });
  });

  it('REQ-CH-002 reads the inbox prefix through the S3 channel client and deletes after store', async () => {
    const clock = new TestClock(new Date(Date.now() + 5_000));
    const s3 = new MemoryS3Server({ clock });
    s3.createBucket('spur-inbox');
    s3.putObject('spur-inbox', 't/x/inbox/c/m1', raw('o.edi', BYTES));
    s3.putObject('spur-inbox', 't/x/inbox/c/deeper/m2', raw('p.edi', BYTES));
    const adapter = createSesInInboundAdapter({
      inbox: { bucket: 'spur-inbox', region: 'us-east-1', clientFactory: s3.factory },
    });
    const h = mailPollHarness(adapter, {}, clock.now());
    expect(await h.test({ inboxPrefix: 't/x/inbox/c' })).toMatchObject({ ok: true });
    const result = await h.poll({ inboxPrefix: 't/x/inbox/c', postAction: 'delete' });
    expect(result).toMatchObject({ received: 1 });
    expect(s3.keys('spur-inbox')).toEqual(['t/x/inbox/c/deeper/m2']);
  });

  it('REQ-CON-003 settings need exactly one source, and folder and bucket only where allowed', async () => {
    const schema = createSesInInboundAdapter().settings;
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ folder: '/a', inboxPrefix: 'b' }).success).toBe(false);
    expect(schema.safeParse({ folder: 'relative' }).success).toBe(false);
    expect(schema.safeParse({ allowedSenders: ['nope'], folder: '/a' }).success).toBe(false);
    const h = mailPollHarness(createSesInInboundAdapter(), {});
    expect(await h.test({ folder: tempFolder() })).toMatchObject({ errorCode: 'CONFIG_INVALID' });
    expect(await h.test({ inboxPrefix: 'p/' })).toMatchObject({ errorCode: 'CONFIG_INVALID' });
  });
});
