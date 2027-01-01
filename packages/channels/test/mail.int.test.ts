import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { ImapFlow } from 'imapflow';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createImapInboundAdapter } from '../src/imap/adapter.ts';
import { parseMailMessage } from '../src/mail/mime.ts';
import { createPop3InboundAdapter } from '../src/pop3/adapter.ts';
import { createSmtpOutboundAdapter } from '../src/smtp/adapter.ts';
import type { OutgoingFile } from '../src/types.ts';
import {
  describeInboundChannel,
  describeOutboundChannel,
  type InboundChannelHarness,
} from '../testing/index.ts';
import { GREENMAIL_STARTUP_OPT } from './greenmail-twin.ts';
import { captureLogger, OFF, TENANT } from './helpers.ts';
import { mailWithAttachments } from './mail-fixtures.ts';
import { mailPollHarness, serialized } from './mail-helpers.ts';
import { testCertificate } from './tls-cert.ts';

// WP-406 against the twins pinned in docker/compose.yaml: Mailpit for `smtp`, GreenMail for
// `imap` and `pop3`. Both run with Testcontainers on random host ports, with TLS from a
// certificate generated for this run (REQ-SEC-004: the channels have no clear text mode).

function composeImage(service: string): string {
  const file = fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url));
  const compose = parse(readFileSync(file, 'utf8')) as {
    services?: Record<string, { image?: unknown } | undefined>;
  };
  const image = compose.services?.[service]?.image;
  if (typeof image !== 'string') throw new Error(`docker/compose.yaml has no ${service} image`);
  return image;
}

const SMTP_PASSWORD = randomBytes(12).toString('hex');
const IMAP_PASSWORD = randomBytes(12).toString('hex');
const POP3_PASSWORD = randomBytes(12).toString('hex');
const KEYSTORE_PASSWORD = randomBytes(8).toString('hex');
const BODY_MARKER = 'Body text that is never a file.';

let mailpit: StartedTestContainer;
let greenmail: StartedTestContainer;
let host = '';
let mailpitApi = '';
let smtpPort = 0;
let imapsPort = 0;
let imapPort = 0;
let pop3sPort = 0;
let pop3Port = 0;
let closedPort = 0;
const ca = () => testCertificate().cert;

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });

function keystore(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'spur-greenmail-'));
  try {
    const { cert, key } = testCertificate();
    writeFileSync(join(dir, 'cert.pem'), cert);
    writeFileSync(join(dir, 'key.pem'), key);
    execFileSync('openssl', [
      'pkcs12',
      '-export',
      '-inkey',
      join(dir, 'key.pem'),
      '-in',
      join(dir, 'cert.pem'),
      '-name',
      'greenmail',
      '-out',
      join(dir, 'store.p12'),
      '-passout',
      `pass:${KEYSTORE_PASSWORD}`,
    ]);
    return readFileSync(join(dir, 'store.p12'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  const { cert, key } = testCertificate();
  [mailpit, greenmail] = await Promise.all([
    new GenericContainer(composeImage('mailpit'))
      .withEnvironment({
        MP_SMTP_TLS_CERT: '/certs/cert.pem',
        MP_SMTP_TLS_KEY: '/certs/key.pem',
        MP_SMTP_REQUIRE_STARTTLS: 'true',
        MP_SMTP_AUTH: `spur:${SMTP_PASSWORD}`,
      })
      .withCopyContentToContainer([
        { content: cert, target: '/certs/cert.pem', mode: 0o644 },
        { content: key, target: '/certs/key.pem', mode: 0o644 },
      ])
      .withExposedPorts(1025, 8025)
      .withWaitStrategy(Wait.forHttp('/readyz', 8025))
      .withStartupTimeout(120_000)
      .start(),
    new GenericContainer(composeImage('greenmail'))
      .withEnvironment({
        GREENMAIL_OPTS: [
          '-Dgreenmail.setup.test.imap',
          '-Dgreenmail.setup.test.imaps',
          '-Dgreenmail.setup.test.pop3',
          '-Dgreenmail.setup.test.pop3s',
          '-Dgreenmail.hostname=0.0.0.0',
          GREENMAIL_STARTUP_OPT,
          '-Dgreenmail.tls.keystore.file=/certs/store.p12',
          `-Dgreenmail.tls.keystore.password=${KEYSTORE_PASSWORD}`,
          `-Dgreenmail.users=imapuser:${IMAP_PASSWORD}@spur.local,popuser:${POP3_PASSWORD}@spur.local`,
        ].join(' '),
      })
      .withCopyContentToContainer([
        { content: keystore(), target: '/certs/store.p12', mode: 0o644 },
      ])
      .withExposedPorts(3143, 3993, 3110, 3995)
      .withWaitStrategy(Wait.forLogMessage(/Starting GreenMail standalone/))
      .withStartupTimeout(180_000)
      .start(),
  ]);
  host = greenmail.getHost();
  mailpitApi = `http://${mailpit.getHost()}:${mailpit.getMappedPort(8025)}/api/v1`;
  smtpPort = mailpit.getMappedPort(1025);
  imapPort = greenmail.getMappedPort(3143);
  imapsPort = greenmail.getMappedPort(3993);
  pop3Port = greenmail.getMappedPort(3110);
  pop3sPort = greenmail.getMappedPort(3995);
  closedPort = await freePort();
  // GreenMail logs its start before every listener is up; wait for IMAPS to answer.
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await withMailbox('imapuser', IMAP_PASSWORD, async () => {});
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});

afterAll(async () => {
  await Promise.all([mailpit?.stop(), greenmail?.stop()]);
});

/** Drives a GreenMail mailbox outside the adapters, over IMAPS. */
async function withMailbox<T>(
  user: string,
  pass: string,
  work: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const client = new ImapFlow({
    host,
    port: imapsPort,
    secure: true,
    tls: { ca: ca() },
    auth: { user, pass },
    logger: false,
  });
  client.on('error', () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

interface Box {
  uid: number;
  seen: boolean;
  names: string[];
  attachments: Buffer[];
}

async function messagesIn(client: ImapFlow, mailbox: string): Promise<Box[]> {
  const opened = await client.mailboxOpen(mailbox);
  if (opened.exists === 0) return [];
  const found: Box[] = [];
  for await (const m of client.fetch('1:*', { uid: true, flags: true, source: true })) {
    const parsed = await parseMailMessage(m.source ?? Buffer.alloc(0));
    found.push({
      uid: m.uid,
      seen: m.flags?.has('\\Seen') ?? false,
      names: parsed.attachments.map((a) => a.filename),
      attachments: parsed.attachments.map((a) => a.content),
    });
  }
  return found;
}

async function purge(client: ImapFlow, mailbox: string) {
  const opened = await client.mailboxOpen(mailbox).catch(() => undefined);
  if (opened !== undefined && opened.exists > 0) await client.messageDelete('1:*');
}

const now = () => new Date().toUTCString();

/** Inbound harness over one GreenMail user; names are attachment names. */
async function mailboxHarness(
  user: string,
  pass: string,
  adapter: InboundChannelHarness['adapter'],
  settings: Record<string, unknown>,
  supportsMove: boolean,
): Promise<InboundChannelHarness> {
  await withMailbox(user, pass, async (c) => {
    await c.mailboxCreate('Done').catch(() => undefined);
    await purge(c, 'INBOX');
    await purge(c, 'Done');
  });
  const clock = new TestClock(new Date(Date.now() + 5_000));
  const put = (name: string, bytes: Uint8Array) =>
    withMailbox(user, pass, async (c) => {
      await c.append('INBOX', mailWithAttachments([{ filename: name, bytes }], { date: now() }));
    });
  const namesIn = (mailbox: string) =>
    withMailbox(user, pass, async (c) => (await messagesIn(c, mailbox)).flatMap((m) => m.names));
  return {
    adapter,
    settings,
    secrets: { username: user, password: pass },
    wrongSecrets: { username: user, password: 'not-the-password' },
    unreachableSettings: { ...settings, port: closedPort },
    moveTo: 'Done',
    supportsMove,
    remote: {
      put,
      async append(name, bytes) {
        const before = await withMailbox(user, pass, async (c) => {
          const found = (await messagesIn(c, 'INBOX')).find((m) => m.names.includes(name));
          if (found !== undefined) await c.messageDelete(String(found.uid), { uid: true });
          return found?.attachments[0] ?? Buffer.alloc(0);
        });
        await put(name, Buffer.concat([before, bytes]));
      },
      names: () => namesIn('INBOX'),
      movedNames: () => namesIn('Done'),
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
}

const imapSettings = () => ({ host, port: imapsPort, security: 'tls', caCertificate: ca() });
const pop3Settings = () => ({ host, port: pop3sPort, security: 'tls', caCertificate: ca() });

describeInboundChannel('imap (GreenMail)', () =>
  mailboxHarness('imapuser', IMAP_PASSWORD, createImapInboundAdapter(OFF), imapSettings(), true),
);

describeInboundChannel('pop3 (GreenMail)', () =>
  mailboxHarness('popuser', POP3_PASSWORD, createPop3InboundAdapter(OFF), pop3Settings(), false),
);

async function mailpitMessages(): Promise<{ ID: string }[]> {
  const response = await fetch(`${mailpitApi}/messages`);
  return ((await response.json()) as { messages: { ID: string }[] }).messages;
}

interface MailpitMessage {
  Subject: string;
  To: { Address: string }[];
  Cc: { Address: string }[] | null;
  Attachments: { PartID: string; FileName: string; ContentType: string }[];
}

async function mailpitMessage(id: string): Promise<MailpitMessage> {
  return (await (await fetch(`${mailpitApi}/message/${id}`)).json()) as MailpitMessage;
}

async function mailpitPart(id: string, part: string): Promise<Uint8Array> {
  return new Uint8Array(
    await (await fetch(`${mailpitApi}/message/${id}/part/${part}`)).arrayBuffer(),
  );
}

const smtpSettings = () => ({
  host: mailpit.getHost(),
  port: smtpPort,
  security: 'starttls',
  caCertificate: ca(),
  from: 'edi@spur.example',
  to: ['orders@partner.example'],
  cc: ['audit@partner.example'],
  subject: 'Spur {artifactId}',
});

describeOutboundChannel('smtp (Mailpit)', async () => {
  await fetch(`${mailpitApi}/messages`, { method: 'DELETE' });
  const attachments = async () => {
    const found: { id: string; part: string; name: string }[] = [];
    for (const m of await mailpitMessages()) {
      for (const a of (await mailpitMessage(m.ID)).Attachments) {
        found.push({ id: m.ID, part: a.PartID, name: a.FileName });
      }
    }
    return found;
  };
  return {
    adapter: createSmtpOutboundAdapter(OFF),
    settings: smtpSettings(),
    secrets: { username: 'spur', password: SMTP_PASSWORD },
    wrongSecrets: { username: 'spur', password: 'not-the-password' },
    unreachableSettings: { ...smtpSettings(), port: closedPort },
    checksExisting: false,
    remote: {
      put: async () => {
        throw new Error('Mail cannot be placed in a relay; the repeat check is skipped');
      },
      async read(name) {
        const found = (await attachments()).find((a) => a.name === name);
        return found === undefined ? undefined : mailpitPart(found.id, found.part);
      },
      names: async () => (await attachments()).map((a) => a.name),
    },
    clock: new TestClock(new Date()),
  };
});

describe('mail channels against their twins (WP-406)', () => {
  const A = Uint8Array.from({ length: 700 }, (_, i) => (i * 7) % 256);
  const B = Uint8Array.from({ length: 900 }, (_, i) => (i * 13) % 256);

  it('REQ-CH-001 smtp: a sent file arrives as one attachment with recipients, subject and exact bytes', async () => {
    await fetch(`${mailpitApi}/messages`, { method: 'DELETE' });
    const adapter = createSmtpOutboundAdapter(OFF);
    const settings = adapter.settings.parse(smtpSettings());
    const file: OutgoingFile = {
      artifactId: '0190a8f0-0000-7000-8000-0000000000b7',
      filename: 'ORDERS_1.edi',
      size: A.length,
      sha256: createHash('sha256').update(A).digest('hex'),
      open: async () => Readable.from([Buffer.from(A)]),
    };
    const ctx = {
      tenantId: TENANT,
      channel: {
        id: '0190a8f0-0000-7000-8000-0000000000c9',
        code: 'mail',
        name: 'Mail',
        direction: 'out' as const,
        type: 'smtp',
        settings: {},
        timezone: 'UTC',
        archive: false,
      },
      runId: '0190a8f0-0000-7000-8000-0000000000f9',
      clock: new TestClock(new Date()),
      logger: captureLogger(),
      signal: new AbortController().signal,
    };
    await adapter.send(ctx, file, settings, { username: 'spur', password: SMTP_PASSWORD });
    const [listed] = await mailpitMessages();
    const message = await mailpitMessage(listed?.ID ?? '');
    expect(message.Subject).toBe(`Spur ${file.artifactId}`);
    expect(message.To.map((t) => t.Address)).toEqual(['orders@partner.example']);
    expect(message.Cc?.map((t) => t.Address)).toEqual(['audit@partner.example']);
    expect(message.Attachments.map((a) => a.FileName)).toEqual(['ORDERS_1.edi']);
    expect(await mailpitPart(listed?.ID ?? '', message.Attachments[0]?.PartID ?? '')).toEqual(A);
  });

  for (const postAction of ['delete', 'move', 'markSeen'] as const) {
    it(`REQ-CH-002 imap: two attachments yield two files; ${postAction} only after both are stored`, async () => {
      const h = await mailboxHarness(
        'imapuser',
        IMAP_PASSWORD,
        createImapInboundAdapter(OFF),
        imapSettings(),
        true,
      );
      const raw = mailWithAttachments(
        [
          { filename: 'a.edi', bytes: A },
          { filename: 'b.edi', bytes: B },
        ],
        { date: now() },
      );
      await withMailbox('imapuser', IMAP_PASSWORD, (c) => c.append('INBOX', raw));
      const poll = mailPollHarness(h.adapter, h.secrets);
      const settings = {
        ...imapSettings(),
        postAction,
        maxConcurrency: 1,
        ...(postAction === 'move' ? { moveTo: 'Done' } : {}),
      };
      poll.sink.failNext = new Error('store failed');
      const failed = await poll.poll(settings);
      expect(failed).toMatchObject({ received: 1, failed: 1 });
      const untouched = await withMailbox('imapuser', IMAP_PASSWORD, (c) => messagesIn(c, 'INBOX'));
      expect(untouched).toMatchObject([{ seen: false, names: ['a.edi', 'b.edi'] }]);

      const result = await poll.poll(settings);
      expect(result).toMatchObject({ received: 2, failed: 0 });
      expect((await poll.received()).slice(1)).toEqual([
        { name: 'a.edi', bytes: A },
        { name: 'b.edi', bytes: B },
      ]);
      const after = await withMailbox('imapuser', IMAP_PASSWORD, async (c) => ({
        inbox: await messagesIn(c, 'INBOX'),
        done: await messagesIn(c, 'Done'),
      }));
      if (postAction === 'markSeen') expect(after.inbox).toMatchObject([{ seen: true }]);
      else expect(after.inbox).toEqual([]);
      expect(after.done).toHaveLength(postAction === 'move' ? 1 : 0);
      const logs = serialized(poll.logger.lines);
      expect(logs).not.toContain(IMAP_PASSWORD);
      expect(logs).not.toContain(BODY_MARKER);
      expect(logs).not.toContain(Buffer.from(A).toString('base64').slice(0, 40));
    });
  }

  it('REQ-CH-002 pop3: delete only after the store; leave does not fetch again', async () => {
    const h = await mailboxHarness(
      'popuser',
      POP3_PASSWORD,
      createPop3InboundAdapter(OFF),
      pop3Settings(),
      false,
    );
    await h.remote.put('one.edi', A);
    const poll = mailPollHarness(h.adapter, h.secrets);
    poll.sink.failNext = new Error('store failed');
    expect(await poll.poll({ ...pop3Settings(), postAction: 'delete' })).toMatchObject({
      failed: 1,
    });
    expect(await h.remote.names()).toEqual(['one.edi']);
    expect(await poll.poll({ ...pop3Settings(), postAction: 'delete' })).toMatchObject({
      received: 1,
    });
    expect(await h.remote.names()).toEqual([]);

    await h.remote.put('two.edi', B);
    expect(await poll.poll({ ...pop3Settings(), postAction: 'leave' })).toMatchObject({
      received: 1,
    });
    const again = await poll.poll({ ...pop3Settings(), postAction: 'leave' });
    expect(again).toMatchObject({ received: 0, skipped: { remembered: 1 } });
    expect(await h.remote.names()).toEqual(['two.edi']);
    expect(serialized(poll.logger.lines)).not.toContain(POP3_PASSWORD);
  });

  it('REQ-SEC-004 imap and pop3 STARTTLS connect and authenticate on the plain ports', async () => {
    const imap = mailPollHarness(createImapInboundAdapter(OFF), {
      username: 'imapuser',
      password: IMAP_PASSWORD,
    });
    const starttls = { host, security: 'starttls', caCertificate: ca() };
    expect(await imap.test({ ...starttls, port: imapPort })).toMatchObject({ ok: true });
    const pop3 = mailPollHarness(createPop3InboundAdapter(OFF), {
      username: 'popuser',
      password: POP3_PASSWORD,
    });
    expect(await pop3.test({ ...starttls, port: pop3Port })).toMatchObject({ ok: true });
  });

  it('REQ-CH-005 wrong credentials give CHANNEL_AUTH and a closed port CHANNEL_UNREACHABLE, without secrets', async () => {
    const cases = [
      [createImapInboundAdapter(OFF), imapSettings(), 'imapuser'],
      [createPop3InboundAdapter(OFF), pop3Settings(), 'popuser'],
    ] as const;
    for (const [adapter, settings, user] of cases) {
      const h = mailPollHarness(adapter, { username: user, password: 'wrong-password-xyz' });
      const wrong = await h.test(settings);
      expect(wrong).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
      const closed = await h.test({ ...settings, port: closedPort });
      expect(closed).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
      const polled = await h.poll(settings);
      expect(polled.errorCode).toBe('CHANNEL_AUTH');
      expect(serialized(h.logger.lines, wrong, closed, polled)).not.toContain('wrong-password-xyz');
    }
  });
});
