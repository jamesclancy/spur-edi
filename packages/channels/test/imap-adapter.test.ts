import { describe, expect, it } from 'vitest';
import { createImapInboundAdapter } from '../src/imap/adapter.ts';
import { type ImapConnect, type ImapSearch, toImapError } from '../src/imap/client.ts';
import { OFF } from './helpers.ts';
import { mailWithAttachments, NO_ATTACHMENTS } from './mail-fixtures.ts';
import { mailPollHarness, serialized } from './mail-helpers.ts';

const SECRET = 'imap-secret-value-456';
const A = Uint8Array.from({ length: 200 }, (_, i) => i);
const B = Uint8Array.from({ length: 300 }, (_, i) => 255 - (i % 256));

interface StoredMessage {
  raw: Buffer;
  seen: boolean;
  mailbox: string;
}

/** An in-memory mailbox behind the ImapSession interface. */
function fakeServer() {
  const messages = new Map<number, StoredMessage>();
  const ops: string[] = [];
  const searches: ImapSearch[] = [];
  let next = 1;
  const state = { uidValidity: '7' };
  const server = {
    state,
    messages,
    ops,
    searches,
    add(raw: Buffer, mailbox = 'INBOX') {
      messages.set(next, { raw, seen: false, mailbox });
      return next++;
    },
    inbox: () => [...messages.entries()].filter(([, m]) => m.mailbox === 'INBOX'),
    connect: (async (s: Parameters<ImapConnect>[0], secrets: Parameters<ImapConnect>[1]) => {
      if (secrets.password !== SECRET) throw toImapError({ authenticationFailed: true });
      return {
        uidValidity: state.uidValidity,
        async search(query) {
          searches.push(query);
          return [...messages.entries()]
            .filter(([, m]) => m.mailbox === s.mailbox && (!query.unseen || !m.seen))
            .map(([uid, m]) => ({ uid, size: m.raw.length, internalDate: new Date(0) }));
        },
        async download(uid) {
          ops.push(`download:${uid}`);
          return messages.get(uid)?.raw ?? Buffer.alloc(0);
        },
        async delete(uid) {
          ops.push(`delete:${uid}`);
          messages.delete(uid);
        },
        async move(uid, mailbox) {
          ops.push(`move:${uid}:${mailbox}`);
          const m = messages.get(uid);
          if (m) m.mailbox = mailbox;
        },
        async markSeen(uid) {
          ops.push(`seen:${uid}`);
          const m = messages.get(uid);
          if (m) m.seen = true;
        },
        async close() {},
      };
    }) as ImapConnect,
  };
  return server;
}

const SETTINGS = { host: 'imap.partner.example', security: 'tls' };

function setup() {
  const server = fakeServer();
  const h = mailPollHarness(createImapInboundAdapter({ ...OFF, connect: server.connect }), {
    username: 'spur',
    password: SECRET,
  });
  return { server, h };
}

const twoAttachments = () =>
  mailWithAttachments([
    { filename: 'a.edi', bytes: A },
    { filename: 'b.edi', bytes: B },
  ]);

describe('imap adapter (WP-406)', () => {
  for (const postAction of ['delete', 'move', 'markSeen'] as const) {
    it(`REQ-CH-002 two attachments yield two files; ${postAction} runs only after both are stored`, async () => {
      const { server, h } = setup();
      const uid = server.add(twoAttachments());
      const extra = postAction === 'move' ? { moveTo: 'Done' } : {};
      const result = await h.poll({ ...SETTINGS, postAction, ...extra });
      expect(result).toMatchObject({ received: 2, failed: 0 });
      expect(await h.received()).toEqual([
        { name: 'a.edi', bytes: A },
        { name: 'b.edi', bytes: B },
      ]);
      const action = { delete: `delete:${uid}`, move: `move:${uid}:Done`, markSeen: `seen:${uid}` };
      expect(server.ops).toEqual([`download:${uid}`, action[postAction]]);
      expect(server.searches[0]?.unseen).toBe(postAction === 'markSeen');
    });

    it(`REQ-CH-002 when the sink rejects, ${postAction} leaves the message unchanged`, async () => {
      const { server, h } = setup();
      const uid = server.add(twoAttachments());
      h.sink.failNext = new Error('store failed');
      const extra = postAction === 'move' ? { moveTo: 'Done' } : {};
      const result = await h.poll({ ...SETTINGS, postAction, ...extra, maxConcurrency: 1 });
      expect(result).toMatchObject({ received: 1, failed: 1 });
      expect(server.ops).toEqual([`download:${uid}`]);
      expect(server.messages.get(uid)).toMatchObject({ mailbox: 'INBOX', seen: false });
    });
  }

  it('REQ-CH-002 leave remembers the message, so the next poll does not download it', async () => {
    const { server, h } = setup();
    server.add(twoAttachments());
    expect(await h.poll({ ...SETTINGS, postAction: 'leave' })).toMatchObject({ received: 2 });
    const second = await h.poll({ ...SETTINGS, postAction: 'leave' });
    expect(second).toMatchObject({ received: 0, skipped: { remembered: 1 } });
    expect(server.ops.filter((op) => op.startsWith('download'))).toHaveLength(1);
  });

  it('REQ-CH-002 leave after a partial failure receives only the missing attachment', async () => {
    const { server, h } = setup();
    server.add(twoAttachments());
    h.sink.failNext = new Error('store failed');
    await h.poll({ ...SETTINGS, postAction: 'leave', maxConcurrency: 1 });
    const second = await h.poll({ ...SETTINGS, postAction: 'leave' });
    expect(second).toMatchObject({ received: 1, failed: 0 });
    const third = await h.poll({ ...SETTINGS, postAction: 'leave' });
    expect(third).toMatchObject({ received: 0, skipped: { remembered: 1 } });
  });

  const attachments = (prefix: string, count: number) =>
    mailWithAttachments(
      Array.from({ length: count }, (_, i) => ({
        filename: `${prefix}-${i + 1}.edi`,
        bytes: Uint8Array.from([i + 1, i + 1, i + 1]),
      })),
    );

  for (const postAction of ['delete', 'move', 'markSeen', 'leave'] as const) {
    it(`REQ-CH-002 a message with more attachments than maxFilesPerPoll is rejected, not stalled (${postAction})`, async () => {
      const { server, h } = setup();
      const big = server.add(attachments('big', 3));
      const next = server.add(attachments('next', 1));
      const extra = postAction === 'move' ? { moveTo: 'Done' } : {};
      const settings = { ...SETTINGS, postAction, ...extra, maxFilesPerPoll: 2 };
      for (let poll = 1; poll <= 3; poll++) {
        const result = await h.poll(settings);
        expect(result).toMatchObject({
          received: poll === 1 ? 1 : 0,
          duplicates: 0,
          failed: 1,
          errorCode: 'CHANNEL_REJECTED',
        });
      }
      expect((await h.received()).map((r) => r.name)).toEqual(['next-1.edi']);
      expect(server.messages.get(big)).toMatchObject({ mailbox: 'INBOX', seen: false });
      expect(server.ops.filter((op) => !op.startsWith('download'))).toEqual(
        postAction === 'leave'
          ? []
          : [
              { delete: `delete:${next}`, move: `move:${next}:Done`, markSeen: `seen:${next}` }[
                postAction
              ],
            ],
      );
      expect(serialized(h.logger.lines)).not.toContain('AQEB');
    });
  }

  it('REQ-CH-002 maxFilesPerPoll counts whole messages, so a started message finishes in its poll', async () => {
    const { server, h } = setup();
    const first = server.add(attachments('first', 2));
    const second = server.add(attachments('second', 2));
    const settings = { ...SETTINGS, postAction: 'delete', maxFilesPerPoll: 3 };
    expect(await h.poll(settings)).toMatchObject({
      received: 2,
      duplicates: 0,
      failed: 0,
      skipped: { limit: 2 },
    });
    expect(server.ops.filter((op) => op.startsWith('delete'))).toEqual([`delete:${first}`]);
    expect(await h.poll(settings)).toMatchObject({ received: 2, duplicates: 0, failed: 0 });
    expect(server.ops.filter((op) => op.startsWith('delete'))).toEqual([
      `delete:${first}`,
      `delete:${second}`,
    ]);
    expect((await h.received()).map((r) => r.name)).toEqual([
      'first-1.edi',
      'first-2.edi',
      'second-1.edi',
      'second-2.edi',
    ]);
  });

  it('REQ-CH-002 the include filter counts the message as filtered when nothing matches', async () => {
    const { server, h } = setup();
    server.add(twoAttachments());
    const include = { kind: 'glob', pattern: '*.xml' };
    const result = await h.poll({ ...SETTINGS, postAction: 'delete', include });
    expect(result).toMatchObject({ received: 0, skipped: { filtered: 1 } });
    expect(server.inbox()).toHaveLength(1);
  });

  it('REQ-CH-002 a changed UIDVALIDITY leaves the message alone', async () => {
    const { server } = setup();
    const uid = server.add(twoAttachments());
    const connect = server.connect;
    let calls = 0;
    server.connect = (async (s, secrets) => {
      calls++;
      if (calls > 1) server.state.uidValidity = '8';
      return connect(s, secrets);
    }) as ImapConnect;
    const adapter = createImapInboundAdapter({ ...OFF, connect: (s, x) => server.connect(s, x) });
    const h2 = mailPollHarness(adapter, { username: 'spur', password: SECRET });
    expect(await h2.poll({ ...SETTINGS, postAction: 'delete' })).toMatchObject({ received: 2 });
    expect(server.messages.has(uid)).toBe(true);
  });

  it('REQ-CH-002 messages without attachments are skipped, remembered and counted', async () => {
    const { server, h } = setup();
    server.add(NO_ATTACHMENTS);
    const first = await h.poll({ ...SETTINGS, postAction: 'delete' });
    expect(first).toMatchObject({ received: 0, skipped: { empty: 1 } });
    const second = await h.poll({ ...SETTINGS, postAction: 'delete' });
    expect(second).toMatchObject({ skipped: { empty: 0, remembered: 1 } });
    expect(server.inbox()).toHaveLength(1);
  });

  it('REQ-CH-005 wrong credentials give CHANNEL_AUTH without the secret in logs (REQ-CH-004)', async () => {
    const { h } = setup();
    expect(await h.test(SETTINGS)).toMatchObject({ ok: true });
    const wrong = await h.test(SETTINGS, { username: 'spur', password: 'bad-imap-password' });
    expect(wrong).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    expect(serialized(h.logger.lines, wrong)).not.toMatch(/imap-secret-value|bad-imap-password/);
  });

  it('REQ-CH-002 settings require moveTo for move and accept a search filter', () => {
    const schema = createImapInboundAdapter(OFF).settings;
    expect(schema.safeParse({ ...SETTINGS, postAction: 'move' }).success).toBe(false);
    const parsed = schema.parse({ ...SETTINGS, search: { from: 'orders@partner.example' } });
    expect(parsed).toMatchObject({ mailbox: 'INBOX', postAction: 'leave', minAgeSeconds: 0 });
    expect(schema.safeParse({ ...SETTINGS, security: 'none' }).success).toBe(false);
  });
});

describe('imap error mapping (REQ-CON-004)', () => {
  it.each([
    [{ authenticationFailed: true }, 'CHANNEL_AUTH'],
    [{ tlsFailed: true }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'GREETING_TIMEOUT' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'NoConnection' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'LiteralTooLarge' }, 'CHANNEL_REJECTED'],
    [{ serverResponseCode: 'NONEXISTENT' }, 'CONFIG_INVALID'],
    [Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 'CHANNEL_UNREACHABLE'],
    [new Error('other'), 'INTERNAL'],
  ])('maps %o to %s', (error, code) => {
    expect(toImapError(error).code).toBe(code);
  });
});
