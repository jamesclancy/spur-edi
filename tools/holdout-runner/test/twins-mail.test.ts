import { readFileSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { type AddressInfo, createServer as createTcpServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { finalOutboundSymptoms, outboundSymptoms } from '../src/checks.ts';
import { localTargetFromEnv } from '../src/local/env.ts';
import { createLocalTarget } from '../src/local/target.ts';
import type { TwinChannel } from '../src/local/twins/driver.ts';
import { mailTwinDrivers } from '../src/local/twins/index.ts';
import {
  composeDrop,
  createMailboxDriver,
  imapflowConnect,
  parseHostPort,
  RUNNER_ADDRESS,
} from '../src/local/twins/mailbox.ts';
import { attachmentNames, createSmtpDriver, mailpitHttpClient } from '../src/local/twins/smtp.ts';
import { UsageError } from '../src/manifest.ts';
import { SetupError } from '../src/target.ts';
import { tempRoot } from './helpers.ts';
import { MemoryGreenMail, MemoryMailpit } from './mail-twin-stubs.ts';

const TLS_DIR = new URL('../../../docker/mail-tls/', import.meta.url);
const CA = readFileSync(new URL('dev-only-ca.pem', TLS_DIR), 'utf8');
const SERVER_CERT = readFileSync(new URL('dev-only-server.pem', TLS_DIR), 'utf8');
const SERVER_KEY = readFileSync(new URL('dev-only-server-key.pem', TLS_DIR), 'utf8');

const HOST = 'mail.twin.example';
const USER = 'spur';
const PASS = 'mail-pass';
const ADDRESS = 'orders@partner.example';
const SECRETS = { username: USER, password: PASS };
const PAYLOAD = 'UNH+1+ORDERS secret payload';

const imapChannel = (settings: Record<string, unknown> = {}): TwinChannel => ({
  id: 'c1',
  code: 'mail-in',
  direction: 'in',
  type: 'imap',
  settings: { host: HOST, port: 3993, caCertificate: CA, mailbox: 'Orders', ...settings },
});

const pop3Channel = (settings: Record<string, unknown> = {}): TwinChannel => ({
  id: 'c2',
  code: 'pop-in',
  direction: 'in',
  type: 'pop3',
  settings: { host: HOST, port: 3995, caCertificate: CA, ...settings },
});

const smtpChannel = (settings: Record<string, unknown> = {}): TwinChannel => ({
  id: 'c3',
  code: 'mail-out',
  direction: 'out',
  type: 'smtp',
  settings: {
    host: HOST,
    port: 1025,
    security: 'starttls',
    caCertificate: CA,
    from: 'edi@spur.example',
    to: [ADDRESS, 'cc@partner.example'],
    ...settings,
  },
});

/** Runs a step and returns its error message, checking it leaks nothing (AC6). */
async function failure(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SetupError);
  const message = (error as Error).message;
  for (const leak of [HOST, USER, PASS, ADDRESS, 'partner', 'Orders', 'holdout', PAYLOAD]) {
    expect(message).not.toContain(leak);
  }
  return message;
}

const servers: { close(): unknown }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function listen<T extends Server | ReturnType<typeof createTcpServer>>(
  server: T,
): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe('mail drops on the imap and pop3 twins (WP-314e)', () => {
  it('WP-314e composes one message per drop: the runner as sender, the scenario token as subject, the file as its only attachment', async () => {
    const raw = (
      await composeDrop('orders-imap-1a2b3c4d', 'orders.edi', Buffer.from('UNH'))
    ).toString();
    expect(raw).toMatch(/^From: holdout-runner@runner\.spur\.invalid\r?$/m);
    expect(raw).toMatch(/^Subject: Spur holdout orders-imap-1a2b3c4d\r?$/m);
    expect(raw).toMatch(/^Content-Type: multipart\/mixed;/m);
    const dispositions = raw.match(/^Content-Disposition: attachment; filename=(.*)$/gm) ?? [];
    expect(dispositions).toHaveLength(1);
    expect(dispositions[0]).toContain('orders.edi');
    expect(raw).toContain(Buffer.from('UNH').toString('base64'));
    expect(RUNNER_ADDRESS).toBe('holdout-runner@runner.spur.invalid');
  });

  it('WP-314e AC1 AC2 AC3 an imap drop goes over TLS to the channel mailbox as its user; a pop3 drop goes to INBOX at the IMAPS endpoint of the environment', async () => {
    const mail = new MemoryGreenMail();
    const driver = createMailboxDriver(
      { connect: mail.connect, greenmailImaps: '127.0.0.9:4993' },
      { scenario: 'orders-imap-1a2b' },
    );
    await driver.prepare(imapChannel(), SECRETS);
    await driver.drop(imapChannel(), SECRETS, 'orders.edi', Buffer.from(PAYLOAD));
    const box = mail.box(USER, 'Orders') ?? [];
    expect(box).toHaveLength(1);
    expect(String(box[0])).toContain('Subject: Spur holdout orders-imap-1a2b');
    expect(String(box[0])).toContain(Buffer.from(PAYLOAD).toString('base64').slice(0, 20));
    expect(mail.connections[0]).toMatchObject({
      host: HOST,
      port: 3993,
      secure: true,
      user: USER,
      pass: PASS,
      tls: {
        host: HOST,
        servername: HOST,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ca: CA,
      },
    });

    await driver.drop(pop3Channel(), SECRETS, 'orders.edi', Buffer.from(PAYLOAD));
    expect(mail.box(USER)).toHaveLength(1);
    expect(mail.connections.at(-1)).toMatchObject({
      host: '127.0.0.9',
      port: 4993,
      secure: true,
      tls: { servername: undefined, rejectUnauthorized: true, minVersion: 'TLSv1.2', ca: CA },
    });

    // STARTTLS for an imap channel set to it, on the protocol's port; never clear text.
    await driver.clean(imapChannel(), SECRETS);
    await driver.prepare(imapChannel({ security: 'starttls', port: undefined }), SECRETS);
    expect(mail.connections.at(-1)).toMatchObject({ port: 143, secure: false });
    await driver
      .prepare(
        imapChannel({ port: undefined, mailbox: undefined, caCertificate: undefined }),
        SECRETS,
      )
      .catch(() => {});
    expect(mail.connections.at(-1)).toMatchObject({ port: 993, secure: true });
    expect(mail.connections.at(-1)?.tls).not.toHaveProperty('ca');
    await driver.close();
  });

  it('WP-314e AC4 a mailbox holding a message fails the setup; a missing mailbox is created; messages the scenario left are removed', async () => {
    const mail = new MemoryGreenMail();
    const driver = createMailboxDriver({ connect: mail.connect });
    mail.box(USER)?.push(Buffer.from('left over'));
    expect(await failure(driver.prepare(pop3Channel(), SECRETS))).toBe(
      'channel pop-in: the twin location is not empty',
    );
    expect(mail.box(USER)).toHaveLength(1);
    await driver.clean(pop3Channel(), SECRETS);
    expect(mail.box(USER)).toEqual([]);
    await driver.prepare(pop3Channel(), SECRETS);

    expect(mail.box(USER, 'Orders')).toBeUndefined();
    await driver.prepare(imapChannel(), SECRETS);
    expect(mail.box(USER, 'Orders')).toEqual([]);
    await driver.drop(imapChannel(), SECRETS, 'a.edi', Buffer.from('a'));
    await driver.clean(imapChannel(), SECRETS);
    expect(mail.box(USER, 'Orders')).toEqual([]);
  });

  it('Q-395 point 1 AC6 a mailbox the server answers with a plain NO and does not list is created; NONEXISTENT too; a listed mailbox refused, or a refused login, fails', async () => {
    // GreenMail: a plain NO, no response code.
    const mail = new MemoryGreenMail();
    const driver = createMailboxDriver({ connect: mail.connect });
    expect(mail.box(USER, 'Orders')).toBeUndefined();
    await driver.prepare(imapChannel(), SECRETS);
    expect(mail.box(USER, 'Orders')).toEqual([]);
    expect(mail.lists).toBe(1);
    // Created, and then found empty.
    await driver.prepare(imapChannel(), SECRETS);
    expect(mail.lists).toBe(1);
    await driver.drop(imapChannel(), SECRETS, 'a.edi', Buffer.from('a'));
    expect(mail.box(USER, 'Orders')).toHaveLength(1);
    // `clear` uses the same rule: a missing mailbox has nothing to clear.
    await driver.clean(imapChannel({ mailbox: 'Gone' }), SECRETS);
    expect(mail.box(USER, 'Gone')).toBeUndefined();

    const nonexistent = new MemoryGreenMail();
    nonexistent.missingCode = 'NONEXISTENT';
    const second = createMailboxDriver({ connect: nonexistent.connect });
    await second.prepare(imapChannel(), SECRETS);
    expect(nonexistent.box(USER, 'Orders')).toEqual([]);
    expect(nonexistent.lists).toBe(0);

    // A NO for a mailbox that LIST shows is a refusal, never a missing mailbox.
    const refusing = new MemoryGreenMail();
    refusing.boxes.set(`${USER}/Orders`, []);
    refusing.refused.add('Orders');
    const third = createMailboxDriver({ connect: refusing.connect });
    expect(await failure(third.prepare(imapChannel(), SECRETS))).toBe(
      'channel mail-in: the imap twin failed to prepare the location',
    );
    expect(await failure(third.clean(imapChannel(), SECRETS))).toBe(
      'channel mail-in: the imap twin failed to clean',
    );
    // Another response code is a failure too, whatever LIST shows.
    const other = new MemoryGreenMail();
    other.missingCode = 'NOPERM';
    expect(
      await failure(
        createMailboxDriver({ connect: other.connect }).prepare(imapChannel(), SECRETS),
      ),
    ).toBe('channel mail-in: the imap twin failed to prepare the location');
    expect(other.box(USER, 'Orders')).toBeUndefined();
    // A refused login fails the setup with its own symptom, and creates nothing.
    expect(
      await failure(
        driver.prepare(imapChannel({ mailbox: 'New' }), { username: USER, password: 'x' }),
      ),
    ).toBe('channel mail-in: twin refused the login');
    expect(mail.box(USER, 'New')).toBeUndefined();
  });

  it('WP-314e claim keys name the account mailbox: mail:<host>:<user>:<mailbox>, shared by imap INBOX and pop3', () => {
    const driver = createMailboxDriver({ connect: new MemoryGreenMail().connect });
    expect(driver.claimKey(imapChannel({ host: 'Mail.Twin.Example' }), SECRETS)).toBe(
      `mail:${HOST}:${USER}:Orders`,
    );
    expect(driver.claimKey(imapChannel({ mailbox: undefined }), SECRETS)).toBe(
      driver.claimKey(pop3Channel(), SECRETS),
    );
    expect(driver.claimKey(pop3Channel(), SECRETS)).toBe(`mail:${HOST}:${USER}:INBOX`);
    expect(() => driver.claimKey(pop3Channel(), {})).toThrow(
      'channel pop-in: the manifest has no secret for the twin',
    );
    expect(driver.needsSecret).toBe(true);
  });

  it('WP-314e AC6 failures name the channel and type only: a refused login, a certificate, an unreachable twin, a missing secret, invalid settings', async () => {
    const mail = new MemoryGreenMail();
    const driver = createMailboxDriver({ connect: mail.connect });
    expect(await failure(driver.prepare(imapChannel(), { username: USER, password: 'x' }))).toBe(
      'channel mail-in: twin refused the login',
    );
    mail.failNext = Object.assign(new Error(`unable to verify ${HOST}`), {
      code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    });
    expect(await failure(driver.prepare(imapChannel(), SECRETS))).toBe(
      'channel mail-in: twin certificate does not match',
    );
    mail.failNext = Object.assign(new Error(`connect ECONNREFUSED ${HOST}`), {
      code: 'ECONNREFUSED',
    });
    expect(await failure(driver.drop(pop3Channel(), SECRETS, 'a', Buffer.from(PAYLOAD)))).toBe(
      'channel pop-in: the pop3 twin could not be reached over TLS',
    );
    expect(await failure(driver.prepare(imapChannel(), { username: USER }))).toBe(
      'channel mail-in: the manifest has no secret for the twin',
    );
    expect(await failure(driver.prepare(imapChannel({ host: 7 }), SECRETS))).toBe(
      'channel mail-in: the imap twin settings are invalid',
    );
    const bad = createMailboxDriver({ connect: mail.connect, greenmailImaps: 'no-port' });
    expect(await failure(bad.prepare(pop3Channel(), SECRETS))).toBe(
      'channel pop-in: the IMAPS endpoint is invalid',
    );
    // A step that fails after the login names the step.
    const broken = createMailboxDriver({
      connect: async (o) => ({
        ...(await mail.connect(o)),
        append: async () => {
          throw new Error(`append to Orders of ${PAYLOAD}`);
        },
      }),
    });
    expect(await failure(broken.drop(imapChannel(), SECRETS, 'a', Buffer.from(PAYLOAD)))).toBe(
      'channel mail-in: the imap twin failed to drop a file',
    );
    expect(await failure(driver.list(imapChannel(), SECRETS))).toBe(
      'channel mail-in: the imap twin is inbound only',
    );
  });

  it('WP-314e parses the IMAPS endpoint as host:port', () => {
    expect(parseHostPort('127.0.0.1:3993')).toEqual({ host: '127.0.0.1', port: 3993 });
    expect(parseHostPort('greenmail:3993')).toEqual({ host: 'greenmail', port: 3993 });
    expect(parseHostPort('[::1]:3993')).toEqual({ host: '::1', port: 3993 });
    for (const bad of ['3993', 'host:', 'host:0', 'host:70000', 'a b:1']) {
      expect(parseHostPort(bad)).toBeUndefined();
    }
  });
});

describe('REQ-SEC-004 the mailbox driver on real imapflow refuses a twin without TLS (WP-314e AC3)', () => {
  const channel = (port: number, settings: Record<string, unknown> = {}) =>
    imapChannel({ host: '127.0.0.1', port, timeoutMs: 3_000, ...settings });
  const real = () => createMailboxDriver({ connect: imapflowConnect });

  it('WP-314e AC3 a twin that offers no TLS fails the setup and is sent no credential', async () => {
    const received: string[] = [];
    const port = await listen(
      createTcpServer((socket) => {
        socket.on('data', (d) => received.push(String(d)));
        socket.on('error', () => {});
        socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] plain twin ready\r\n');
      }),
    );
    expect(await failure(real().prepare(channel(port), SECRETS))).toBe(
      'channel mail-in: the imap twin could not be reached over TLS',
    );
    expect(received.join('')).not.toContain(PASS);
  });

  it('WP-314e AC3 a STARTTLS twin that does not offer STARTTLS fails the setup and is sent no credential', async () => {
    const received: string[] = [];
    const port = await listen(
      createTcpServer((socket) => {
        socket.on('error', () => {});
        socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] plain twin ready\r\n');
        socket.on('data', (d) => {
          received.push(String(d));
          for (const line of String(d).split('\r\n')) {
            const [tag, command] = line.split(' ');
            if (tag === undefined || command === undefined) continue;
            if (command.toUpperCase() === 'CAPABILITY') {
              socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
            } else socket.write(`${tag} OK done\r\n`);
          }
        });
      }),
    );
    const message = await failure(real().prepare(channel(port, { security: 'starttls' }), SECRETS));
    expect(message).toMatch(/^channel mail-in: /);
    expect(received.join('')).not.toContain(PASS);
  });

  it('WP-314e AC3 a certificate outside the channel CA fails the setup and is sent no credential', async () => {
    const received: string[] = [];
    const port = await listen(
      createTlsServer({ cert: SERVER_CERT, key: SERVER_KEY }, (socket) => {
        socket.on('error', () => {});
        socket.on('data', (d) => received.push(String(d)));
        socket.write('* OK IMAP4rev1 ready\r\n');
      }),
    );
    // No caCertificate: the system roots, which do not hold the dev-only CA.
    expect(
      await failure(real().prepare(channel(port, { caCertificate: undefined }), SECRETS)),
    ).toBe('channel mail-in: twin certificate does not match');
    expect(received.join('')).not.toContain(PASS);
  });
});

describe('the smtp twin reads Mailpit (WP-314e)', () => {
  it('WP-314e attachment names: by file name, a message without one as (no attachment n), a repeated name numbered', () => {
    expect(attachmentNames([['a.json'], [], ['a.json', 'b.json'], [], ['a.json']])).toEqual([
      ['a.json'],
      ['(no attachment 1)'],
      ['a.json (2)', 'b.json'],
      ['(no attachment 2)'],
      ['a.json (3)'],
    ]);
  });

  it('WP-314e lists the attachments of the messages to the first to address, oldest first; other addresses are not read', async () => {
    const mailpit = new MemoryMailpit();
    const driver = createSmtpDriver({ client: mailpit.client, apiUrl: 'http://127.0.0.1:1' });
    await driver.prepare(smtpChannel(), {});
    mailpit.send([ADDRESS], [['order-1.json', '{"a":1}']]);
    mailpit.send(['someone@else.example'], [['other.json', '{}']]);
    // Mailpit's `to:` search finds a copy for another address too; it is not the channel's.
    mailpit.send([`x${ADDRESS}`], [['cc.json', '{}']]);
    mailpit.send(['ORDERS@Partner.Example'], [['order-2.json', '{"b":2}']]);
    const files = await driver.list(smtpChannel(), {});
    expect(files.map((f) => [f.name, String(f.bytes)])).toEqual([
      ['order-1.json', '{"a":1}'],
      ['order-2.json', '{"b":2}'],
    ]);
    expect(mailpit.clients[0]).toEqual({
      apiUrl: 'http://127.0.0.1:1',
      caCertificate: CA,
      timeoutMs: 30_000,
    });
    expect(driver.claimKey(smtpChannel({ to: ['Orders@Partner.Example'] }))).toBe(
      `smtp:${ADDRESS}`,
    );
    expect(driver.needsSecret).toBe(false);
  });

  it('WP-314e AC4 messages to the address fail the setup; clean deletes only the scenario messages', async () => {
    const mailpit = new MemoryMailpit();
    const driver = createSmtpDriver({ client: mailpit.client });
    mailpit.send([ADDRESS], [['left.json', '{}']]);
    const other = mailpit.send(['someone@else.example'], [['other.json', '{}']]);
    expect(await failure(driver.prepare(smtpChannel(), {}))).toBe(
      'channel mail-out: the twin location is not empty',
    );
    await driver.clean(smtpChannel(), {});
    expect(mailpit.messages.map((m) => m.id)).toEqual([other]);
    // Nothing left: no delete call, since an empty list would delete every message.
    await driver.clean(smtpChannel(), {});
    expect(mailpit.deletes).toHaveLength(1);
  });

  it('WP-314e AC5 an smtp file sent twice, or a message without attachment, fails No unexpected files', async () => {
    const mailpit = new MemoryMailpit();
    const driver = createSmtpDriver({ client: mailpit.client });
    const manifest = (name: string) => ({
      expect: {
        outbound: [
          { channel: 'mail-out', name, file: 'expected/order.json', compare: 'byte' as const },
        ],
      },
    });
    const expected = [Buffer.from('{"a":1}')];
    const symptoms = async (name: string) => {
      const outbound = new Map([['mail-out', await driver.list(smtpChannel(), {})]]);
      const m = manifest(name);
      const matched = outboundSymptoms(m, outbound, expected);
      return [...matched.symptoms, ...finalOutboundSymptoms(m, outbound, matched.used)];
    };
    mailpit.send([ADDRESS], [['order.json', '{"a":1}']]);
    expect(await symptoms('order.json')).toEqual([]);
    mailpit.send([ADDRESS], [['order.json', '{"a":1}']]);
    expect(await symptoms('order.json')).toEqual([
      '1 unexpected outbound file on channel mail-out',
    ]);
    expect(await symptoms('*')).toEqual([
      'expected outbound file 1 on channel mail-out delivered more than once',
    ]);
    await driver.clean(smtpChannel(), {});
    mailpit.send([ADDRESS], [['order.json', '{"a":1}']]);
    mailpit.send([ADDRESS], []);
    expect((await driver.list(smtpChannel(), {})).map((f) => f.name)).toEqual([
      'order.json',
      '(no attachment 1)',
    ]);
    expect(await symptoms('order.json')).toEqual([
      '1 unexpected outbound file on channel mail-out',
    ]);
  });

  it('WP-314e AC6 smtp failures name the channel and type only', async () => {
    const mailpit = new MemoryMailpit();
    const driver = createSmtpDriver({ client: mailpit.client });
    mailpit.failing = true;
    expect(await failure(driver.list(smtpChannel(), {}))).toBe(
      'channel mail-out: the smtp twin failed to list',
    );
    expect(await failure(driver.prepare(smtpChannel(), {}))).toBe(
      'channel mail-out: the smtp twin failed to prepare the location',
    );
    expect(await failure(driver.clean(smtpChannel(), {}))).toBe(
      'channel mail-out: the smtp twin failed to clean',
    );
    expect(await failure(driver.list(smtpChannel({ to: [] }), {}))).toBe(
      'channel mail-out: the smtp twin settings are invalid',
    );
    expect(await failure(driver.drop(smtpChannel(), {}, 'a', Buffer.from(PAYLOAD)))).toBe(
      'channel mail-out: the smtp twin takes no drops',
    );
    await driver.close();
  });
});

/** A fake Mailpit API: two pages of search results, one message's parts, and deletes. */
function fakeMailpitApi(requests: string[], bodies: string[]) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', (): void => {
      const url = new URL(req.url ?? '/', 'http://x');
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      if (chunks.length > 0) bodies.push(Buffer.concat(chunks).toString());
      const json = (body: unknown) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (url.pathname === '/mp/api/v1/search') {
        const start = Number(url.searchParams.get('start'));
        const all = Array.from({ length: 251 }, (_, i) => ({
          ID: `id${i}`,
          Created: `2026-12-24T10:00:00.${String(i).padStart(3, '0')}Z`,
          To: i === 0 ? null : [{ Name: '', Address: ADDRESS }],
        }));
        json({ messages_count: all.length, messages: all.slice(start, start + 250) });
      } else if (url.pathname === '/mp/api/v1/message/id1') {
        json({ Attachments: [{ PartID: '2', FileName: 'order.json', Size: 7 }] });
      } else if (url.pathname === '/mp/api/v1/message/id1/part/2') res.end('{"a":1}');
      else if (url.pathname === '/mp/api/v1/messages' && req.method === 'DELETE') res.end('ok');
      else res.writeHead(404).end('not found');
    });
  };
}

describe('the Mailpit HTTP API client (WP-314e)', () => {
  it('WP-314e searches every page, reads attachments and parts, and deletes by id', async () => {
    const requests: string[] = [];
    const bodies: string[] = [];
    const port = await listen(createHttpServer(fakeMailpitApi(requests, bodies)));
    const client = mailpitHttpClient({ apiUrl: `http://127.0.0.1:${port}/mp/`, timeoutMs: 5_000 });
    const found = await client.search(ADDRESS);
    expect(found).toHaveLength(251);
    expect(found[0]).toEqual({ id: 'id0', created: '2026-12-24T10:00:00.000Z', to: [] });
    expect(found[1]?.to).toEqual([ADDRESS]);
    expect(requests.slice(0, 2)).toEqual([
      `GET /mp/api/v1/search?query=to%3A%22orders%40partner.example%22&start=0&limit=250`,
      `GET /mp/api/v1/search?query=to%3A%22orders%40partner.example%22&start=250&limit=250`,
    ]);
    expect(await client.attachments('id1')).toEqual([{ partId: '2', fileName: 'order.json' }]);
    expect(String(await client.part('id1', '2'))).toBe('{"a":1}');
    await client.delete([]);
    await client.delete(['id1', 'id2']);
    expect(requests.at(-1)).toBe('DELETE /mp/api/v1/messages');
    expect(bodies).toEqual(['{"IDs":["id1","id2"]}']);
    await expect(client.attachments('missing')).rejects.toThrow('status 404');
  });

  it('WP-314e AC3 an https Mailpit API is checked against the channel CA', async () => {
    const port = await listen(
      createHttpsServer({ cert: SERVER_CERT, key: SERVER_KEY }, fakeMailpitApi([], [])),
    );
    const apiUrl = `https://127.0.0.1:${port}/mp`;
    const trusted = mailpitHttpClient({ apiUrl, caCertificate: CA, timeoutMs: 5_000 });
    expect(await trusted.attachments('id1')).toHaveLength(1);
    const untrusted = mailpitHttpClient({ apiUrl, timeoutMs: 5_000 });
    await expect(untrusted.attachments('id1')).rejects.toThrow();
  });
});

describe('mail twins on the local target (WP-314e)', () => {
  /** A fake API whose bundle holds an imap inbound and an smtp outbound channel. */
  function fakeApi(): Parameters<typeof createLocalTarget>[0] {
    const answers: Record<string, () => unknown> = {
      HoldoutUpload: () => ({ createUpload: { uploadKey: 'k', url: 'http://blobs/put' } }),
      HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h' } }),
      HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } }),
      HoldoutChannels: () => ({
        channels: [
          { ...imapChannel(), direction: 'IN' },
          { ...smtpChannel(), direction: 'OUT' },
        ],
      }),
      HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
    };
    return {
      apiUrl: 'http://api/graphql',
      createTenant: async () => ({ tenantId: 't1', key: 'spur_key' }),
      startWorker: async () => ({ stop: async () => {}, artifacts: async () => [] }),
      fetch: async (url, init) => {
        if (url === 'http://blobs/put') return new Response(null, { status: 200 });
        const body = JSON.parse(String(init?.body)) as { query: string };
        const op = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? '';
        return Response.json({ data: answers[op]?.() });
      },
    };
  }

  it('WP-314e AC1 AC4 a scenario drops into the imap mailbox with its token as subject, reads the smtp messages, and empties both at the end', async () => {
    const mail = new MemoryGreenMail();
    const mailpit = new MemoryMailpit();
    const target = createLocalTarget({
      ...fakeApi(),
      twins: mailTwinDrivers({
        smtp: { client: mailpit.client },
        mailbox: { connect: mail.connect },
      }),
    });
    const session = await target.open({
      name: 'Orders IMAP',
      bundle: Buffer.from('zip'),
      secrets: { 'mail-in': SECRETS },
      channels: ['mail-in', 'mail-out'],
    });
    expect(session.outboundChannels).toEqual(['mail-out']);
    await session.drop('mail-in', 'orders.edi', Buffer.from(PAYLOAD));
    expect(String(mail.box(USER, 'Orders')?.[0])).toMatch(
      /^Subject: Spur holdout orders-imap-[0-9a-f]{8}\r?$/m,
    );
    mailpit.send([ADDRESS], [['order.json', '{}']]);
    expect((await session.outbound('mail-out')).map((f) => f.name)).toEqual(['order.json']);
    await session.close();
    expect(mail.box(USER, 'Orders')).toEqual([]);
    expect(mailpit.messages).toEqual([]);
    await target.close();
  });
});

describe('mail twin environment (WP-314e)', () => {
  const base = { SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db', SPUR_RUNTIME: 'local' };

  it('WP-314e SPUR_HOLDOUT_MAILPIT_API_URL and SPUR_HOLDOUT_GREENMAIL_IMAPS are validated at start; a value is never echoed', async () => {
    for (const [name, value] of [
      ['SPUR_HOLDOUT_MAILPIT_API_URL', 'http://mail.partner.example:8025'],
      ['SPUR_HOLDOUT_MAILPIT_API_URL', 'ftp://127.0.0.1:8025'],
      ['SPUR_HOLDOUT_GREENMAIL_IMAPS', 'greenmail.partner.example'],
    ] as const) {
      const error = await localTargetFromEnv('local', { ...base, [name]: value }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toContain(name);
      expect((error as Error).message).not.toContain('partner');
    }
    for (const env of [
      {},
      {
        SPUR_HOLDOUT_MAILPIT_API_URL: 'https://mailpit.partner.example',
        SPUR_HOLDOUT_GREENMAIL_IMAPS: 'greenmail:3993',
      },
      { SPUR_HOLDOUT_MAILPIT_API_URL: 'http://mailpit:8025' },
    ]) {
      // WP-314c: the runner also needs a writable AS2 stub folder.
      const target = await localTargetFromEnv('local', {
        ...base,
        SPUR_AS2_STUB_DIR: await tempRoot(),
        ...env,
      });
      await target.close();
    }
  });
});
