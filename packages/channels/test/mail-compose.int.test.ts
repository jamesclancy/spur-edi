import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { ImapFlow } from 'imapflow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createImapInboundAdapter } from '../src/imap/adapter.ts';
import { createPop3InboundAdapter } from '../src/pop3/adapter.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createSmtpOutboundAdapter } from '../src/smtp/adapter.ts';
import { testChannel } from '../src/test-connection.ts';
import type { OutgoingFile } from '../src/types.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, OFF, SECRET_REF, TENANT } from './helpers.ts';
import { mailWithAttachments } from './mail-fixtures.ts';
import { mailPollHarness } from './mail-helpers.ts';

// WP-406b: the mail channels against the `mailpit` and `greenmail` services of docker/compose.yaml
// itself, with the committed dev-only TLS material in docker/mail-tls. The two services run as an
// isolated compose project on random free host ports, so they never meet a developer stack.

const run = promisify(execFile);
const repoRoot = join(import.meta.dirname, '../../..');
const composeFile = join(repoRoot, 'docker/compose.yaml');
const CA = readFileSync(join(repoRoot, 'docker/mail-tls/dev-only-ca.pem'), 'utf8');
// The compose defaults from docker/.env.example (dev-only).
const USER = 'spur';
const PASSWORD = 'dev-only-greenmail';
const HOST = '127.0.0.1';

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, HOST, () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });

let dir = '';
let envFile = '';
const ports = { smtp: 0, ui: 0, imaps: 0, pop3s: 0 };

/** The child sees no SPUR_* variables, so only the test env file decides ports. */
const childEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SPUR_')));

const compose = (...args: string[]) =>
  run('docker', ['compose', '-f', composeFile, '--env-file', envFile, ...args], {
    env: childEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });

async function withMailbox<T>(work: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: HOST,
    port: ports.imaps,
    secure: true,
    tls: { ca: CA },
    auth: { user: USER, pass: PASSWORD },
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

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'spur-mail-compose-'));
  envFile = join(dir, 'stack.env');
  const picked = new Set<number>();
  for (const key of Object.keys(ports) as (keyof typeof ports)[]) {
    let port = await freePort();
    while (picked.has(port)) port = await freePort();
    picked.add(port);
    ports[key] = port;
  }
  writeFileSync(
    envFile,
    [
      `COMPOSE_PROJECT_NAME=spur-mail-it-${randomBytes(4).toString('hex')}`,
      `SPUR_MAILPIT_SMTP_PORT=${ports.smtp}`,
      `SPUR_MAILPIT_UI_PORT=${ports.ui}`,
      `SPUR_GREENMAIL_IMAPS_PORT=${ports.imaps}`,
      `SPUR_GREENMAIL_POP3S_PORT=${ports.pop3s}`,
      '',
    ].join('\n'),
  );
  await compose('up', '--detach', '--wait', '--wait-timeout', '240', 'mailpit', 'greenmail');
  // GreenMail's health check reads the in-container plain IMAP port; wait for IMAPS as well.
  for (let attempt = 0; ; attempt++) {
    try {
      await withMailbox(async () => {});
      break;
    } catch (err) {
      if (attempt >= 60) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});

afterAll(async () => {
  if (envFile) await compose('down', '--volumes', '--remove-orphans').catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const mailpitApi = () => `http://${HOST}:${ports.ui}/api/v1`;

const smtpSettings = () => ({
  host: HOST,
  port: ports.smtp,
  security: 'starttls',
  caCertificate: CA,
  from: 'edi@spur.example',
  to: ['orders@partner.example'],
  subject: 'Spur {artifactId}',
});

const smtpChannel = (): CompiledChannel => ({
  id: '0190a8f0-0000-7000-8000-0000000006b1',
  code: 'mail-out',
  name: 'Mail outbound',
  direction: 'out',
  type: 'smtp',
  settings: smtpSettings() as CompiledChannel['settings'],
  secretRef: SECRET_REF,
  timezone: 'UTC',
  archive: false,
});

const imapSettings = () => ({ host: HOST, port: ports.imaps, security: 'tls', caCertificate: CA });
const pop3Settings = () => ({ host: HOST, port: ports.pop3s, security: 'tls', caCertificate: CA });

/** Empties INBOX, then puts one message with `name` as its only attachment. */
async function putMessage(name: string, bytes: Uint8Array): Promise<void> {
  await withMailbox(async (c) => {
    const opened = await c.mailboxOpen('INBOX');
    if (opened.exists > 0) await c.messageDelete('1:*');
    await c.append(
      'INBOX',
      mailWithAttachments([{ filename: name, bytes }], { date: new Date().toUTCString() }),
    );
  });
}

/** One SMTP exchange in clear text: the reply to each line, after the banner. */
async function plainSmtp(lines: readonly string[]): Promise<string[]> {
  const socket = connect({ host: HOST, port: ports.smtp });
  socket.setEncoding('latin1');
  let buffer = '';
  const replies: string[] = [];
  const nextReply = () =>
    new Promise<string>((resolve, reject) => {
      const check = () => {
        // A reply ends with a line whose code is followed by a space.
        const match = buffer.match(/^(?:\d{3}-.*\r?\n)*\d{3} .*\r?\n/);
        if (match) {
          buffer = buffer.slice(match[0].length);
          socket.off('data', onData);
          resolve(match[0]);
        }
      };
      const onData = (chunk: string) => {
        buffer += chunk;
        check();
      };
      socket.on('data', onData);
      socket.once('error', reject);
      check();
    });
  try {
    await nextReply();
    for (const line of lines) {
      socket.write(`${line}\r\n`);
      replies.push(await nextReply());
    }
    return replies;
  } finally {
    socket.destroy();
  }
}

describe('mail channels against the compose mail twins (WP-406b)', () => {
  const A = Uint8Array.from({ length: 640 }, (_, i) => (i * 11) % 256);

  it('AC2 REQ-SEC-004 REQ-CH-005 smtp with starttls and the dev-only CA passes testChannel and sends one attachment', async () => {
    await fetch(`${mailpitApi()}/messages`, { method: 'DELETE' });
    const adapter = createSmtpOutboundAdapter(OFF);
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registry.registerOutbound(adapter);
    const secrets = { username: 'spur', password: 'dev-only-any' };
    const clock = new TestClock(new Date());
    const tested = await testChannel(smtpChannel(), {
      registry,
      secrets: createStaticSecretStore({ [SECRET_REF]: secrets }),
      clock,
      timeoutMs: 10_000,
    });
    expect(tested).toMatchObject({ ok: true });

    const file: OutgoingFile = {
      artifactId: '0190a8f0-0000-7000-8000-0000000006b7',
      filename: 'INVOIC_1.edi',
      size: A.length,
      sha256: createHash('sha256').update(A).digest('hex'),
      open: async () => Readable.from([Buffer.from(A)]),
    };
    await adapter.send(
      {
        tenantId: TENANT,
        channel: smtpChannel(),
        runId: '0190a8f0-0000-7000-8000-0000000006f9',
        clock,
        logger: captureLogger(),
        signal: new AbortController().signal,
      },
      file,
      adapter.settings.parse(smtpSettings()),
      secrets,
    );
    const list = (await (await fetch(`${mailpitApi()}/messages`)).json()) as {
      messages: { ID: string }[];
    };
    expect(list.messages).toHaveLength(1);
    const message = (await (
      await fetch(`${mailpitApi()}/message/${list.messages[0]?.ID}`)
    ).json()) as { Attachments: { PartID: string; FileName: string }[] };
    expect(message.Attachments.map((a) => a.FileName)).toEqual(['INVOIC_1.edi']);
    const part = await fetch(
      `${mailpitApi()}/message/${list.messages[0]?.ID}/part/${message.Attachments[0]?.PartID}`,
    );
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(A);
  });

  for (const [type, adapter, settings] of [
    ['imap', createImapInboundAdapter(OFF), imapSettings],
    ['pop3', createPop3InboundAdapter(OFF), pop3Settings],
  ] as const) {
    it(`AC3 REQ-CH-005 ${type} with tls and the dev-only CA passes testChannel and receives an attachment`, async () => {
      const name = `ORDERS_${type}.edi`;
      await putMessage(name, A);
      const poll = mailPollHarness(adapter, { username: USER, password: PASSWORD });
      expect(await poll.test(settings())).toMatchObject({ ok: true });
      const result = await poll.poll({ ...settings(), postAction: 'delete' });
      expect(result).toMatchObject({ received: 1, failed: 0 });
      expect(await poll.received()).toEqual([{ name, bytes: A }]);
    });
  }

  it('AC4 REQ-SEC-004 a plain SMTP MAIL FROM without STARTTLS is refused', async () => {
    const [ehlo, mailFrom] = await plainSmtp(['EHLO plain.example', 'MAIL FROM:<a@plain.example>']);
    expect(ehlo).toMatch(/^250[ -]STARTTLS/m);
    expect(mailFrom).toMatch(/^5\d\d /);
  });

  it('AC4 REQ-SEC-004 no plain IMAP or POP3 port is published', async () => {
    // Runtime-neutral: `compose port` prints `invalid IP:0` on Docker and nothing on Podman for an
    // unpublished port, so read the publishers that `compose ps` reports instead.
    const { stdout } = await compose('ps', '--format', 'json', 'greenmail');
    const publishers = parseComposePs(stdout).flatMap((c) => c.Publishers ?? []);
    const published = publishers.filter((p) => Number(p.PublishedPort) > 0);
    for (const port of [3143, 3110, 143, 110]) {
      expect(
        published.filter((p) => Number(p.TargetPort) === port),
        `greenmail ${port}`,
      ).toEqual([]);
    }
    expect(published.map((p) => Number(p.PublishedPort)).sort((a, b) => a - b)).toEqual(
      [ports.imaps, ports.pop3s].sort((a, b) => a - b),
    );
    expect(
      published.find((p) => Number(p.TargetPort) === 3993)?.PublishedPort,
      'greenmail 3993',
    ).toBe(ports.imaps);
  });
});

interface ComposePublisher {
  URL?: string;
  TargetPort?: number;
  PublishedPort?: number;
  Protocol?: string;
}

/** `compose ps --format json` prints one object per line (Compose >= 2.21) or one JSON array. */
function parseComposePs(stdout: string): { Publishers?: ComposePublisher[] | null }[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      const parsed: unknown = JSON.parse(line);
      return (Array.isArray(parsed) ? parsed : [parsed]) as {
        Publishers?: ComposePublisher[] | null;
      }[];
    });
}
