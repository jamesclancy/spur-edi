import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMailMessage } from '../src/mail/mime.ts';
import { createChannelRegistry } from '../src/registry.ts';
import {
  createSmtpOutboundAdapter,
  type SmtpOutboundSettings,
  toSmtpError,
} from '../src/smtp/adapter.ts';
import { renderSubject } from '../src/smtp/subject.ts';
import { testChannel } from '../src/test-connection.ts';
import type { OutgoingFile, Secrets } from '../src/types.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, OFF, SECRET_REF, TENANT } from './helpers.ts';
import { serialized } from './mail-helpers.ts';
import { type SmtpStub, type SmtpStubOptions, startSmtpStub } from './smtp-stub.ts';
import { testCertificate } from './tls-cert.ts';

const SECRET = 'smtp-secret-value-789';
const BYTES = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
const clock = new TestClock('2026-12-21T15:30:00.000Z');
const adapter = createSmtpOutboundAdapter(OFF);

let stub: SmtpStub | undefined;
afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

function channelOf(settings: Record<string, unknown>): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000c2',
    code: 'mail-out',
    name: 'Mail out',
    direction: 'out',
    type: 'smtp',
    settings: settings as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'Europe/Berlin',
    archive: false,
  };
}

const file = (extra: Partial<OutgoingFile> = {}): OutgoingFile => ({
  artifactId: '0190a8f0-0000-7000-8000-0000000000a9',
  filename: 'INVOIC_42.edi',
  size: BYTES.length,
  sha256: createHash('sha256').update(BYTES).digest('hex'),
  contentType: 'application/edifact',
  open: async () => Readable.from([Buffer.from(BYTES)]),
  ...extra,
});

async function setup(options: SmtpStubOptions, extra: Record<string, unknown> = {}) {
  stub = await startSmtpStub({ password: SECRET, ...options });
  const settings = adapter.settings.parse({
    host: '127.0.0.1',
    port: stub.port,
    security: options.security,
    caCertificate: testCertificate().cert,
    timeoutMs: 2_000,
    from: 'edi@spur.example',
    to: ['orders@partner.example', 'copy@partner.example'],
    cc: ['audit@partner.example'],
    subject: 'Invoice {controlRef} {date:YYYY-MM-DD}',
    body: 'See attachment.',
    ...extra,
  });
  return { stub, settings };
}

const send = (
  settings: SmtpOutboundSettings,
  f: OutgoingFile,
  secrets: Secrets = { username: 'spur', password: SECRET },
) =>
  adapter.send(
    {
      tenantId: TENANT,
      channel: channelOf(settings),
      runId: '0190a8f0-0000-7000-8000-0000000000f1',
      clock,
      logger: captureLogger(),
      signal: new AbortController().signal,
    },
    f,
    settings,
    secrets,
  );

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('expected a failure');
};

describe('smtp adapter against the scripted relay (WP-406)', () => {
  for (const security of ['tls', 'starttls'] as const) {
    it(`REQ-CH-001 sends the file as one attachment with recipients and subject over ${security}`, async () => {
      const { stub, settings } = await setup({ security });
      const receipt = await send(settings, file({ templateValues: { controlRef: 'CR-7' } }));
      expect(receipt).toMatchObject({ remoteName: 'INVOIC_42.edi', bytes: BYTES.length });
      expect(receipt.remoteId).toMatch(/@/);
      const [message] = stub.messages;
      expect(message?.to).toEqual([
        '<orders@partner.example>',
        '<copy@partner.example>',
        '<audit@partner.example>',
      ]);
      const parsed = await parseMailMessage(Buffer.from(message?.raw ?? '', 'latin1'));
      expect(parsed.attachments).toHaveLength(1);
      expect(parsed.attachments[0]).toMatchObject({
        filename: 'INVOIC_42.edi',
        contentType: 'application/edifact',
      });
      expect(new Uint8Array(parsed.attachments[0]?.content ?? [])).toEqual(BYTES);
      expect(message?.raw).toContain('Subject: Invoice CR-7 2026-12-21');
      if (security === 'starttls') expect(stub.commands).toContain('STARTTLS');
    });
  }

  it('REQ-SEC-004 starttls against a relay without STARTTLS fails and sends nothing in clear', async () => {
    const { stub, settings } = await setup({ security: 'starttls', noStartTls: true });
    const error = await failure(send(settings, file()));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(stub.commands.some((c) => c.startsWith('AUTH') || c.startsWith('MAIL'))).toBe(false);
    expect(stub.messages).toEqual([]);
  });

  it('REQ-SEC-004 plaintext injected after the STARTTLS reply is discarded, not read over TLS', async () => {
    // nodemailer drops bytes buffered before the handshake (RFC 3207 section 6). Were they
    // kept, the forged `250` would answer the EHLO sent over TLS and the session would desync.
    const { stub, settings } = await setup({
      security: 'starttls',
      startTlsInjection: '250 forged-without-auth\r\n535 forged\r\n',
    });
    const receipt = await send(settings, file());
    expect(receipt).toMatchObject({ remoteName: 'INVOIC_42.edi', bytes: BYTES.length });
    expect(stub.commands.filter((c) => c.startsWith('EHLO'))).toHaveLength(2);
    expect(stub.commands).toEqual(expect.arrayContaining(['STARTTLS', 'AUTH PLAIN']));
    expect(stub.messages).toHaveLength(1);
  });

  it('REQ-CH-005 wrong credentials give CHANNEL_AUTH and never show the secret (REQ-CH-004)', async () => {
    const { settings } = await setup({ security: 'tls' });
    const error = await failure(
      send(settings, file(), { username: 'spur', password: 'wrong-pass' }),
    );
    expect(error.code).toBe('CHANNEL_AUTH');
    expect(serialized(error)).not.toMatch(/wrong-pass|smtp-secret-value/);
  });

  it('REQ-CH-001 a permanent 5xx recipient reply gives CHANNEL_REJECTED, a 4xx CHANNEL_UNREACHABLE', async () => {
    const permanent = await setup({ security: 'tls', rcptReply: '550 no such user' });
    expect((await failure(send(permanent.settings, file()))).code).toBe('CHANNEL_REJECTED');
    await stub?.close();
    const transient = await setup({ security: 'tls', dataReply: '451 try later' });
    expect((await failure(send(transient.settings, file()))).code).toBe('CHANNEL_UNREACHABLE');
  });

  it('REQ-CH-005 test connects, negotiates TLS and authenticates without sending', async () => {
    const { stub, settings } = await setup({ security: 'starttls' });
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registry.registerOutbound(adapter);
    const deps = (secrets: Secrets) => ({
      registry,
      secrets: createStaticSecretStore({ [SECRET_REF]: secrets }),
      clock,
    });
    const ok = await testChannel(channelOf(settings), deps({ username: 'spur', password: SECRET }));
    expect(ok).toMatchObject({ ok: true });
    expect(stub.commands).toEqual(expect.arrayContaining(['STARTTLS', 'AUTH PLAIN']));
    expect(stub.commands.some((c) => c.startsWith('MAIL'))).toBe(false);
    const wrong = await testChannel(channelOf(settings), deps({ username: 'spur', password: 'x' }));
    expect(wrong).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    const half = await testChannel(channelOf(settings), deps({ username: 'spur' }));
    expect(half).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    await stub.close();
    const closed = await testChannel(
      channelOf(settings),
      deps({ username: 'spur', password: SECRET }),
    );
    expect(closed).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
  });

  it('REQ-CON-003 settings refuse clear text, bad addresses and counters in the subject', () => {
    const base = { host: 'h', from: 'a@b.example', to: ['c@d.example'] };
    expect(adapter.settings.parse(base)).toMatchObject({
      security: 'tls',
      subject: '{artifactId}',
    });
    expect(adapter.settings.safeParse({ ...base, security: 'none' }).success).toBe(false);
    expect(adapter.settings.safeParse({ ...base, to: ['nope'] }).success).toBe(false);
    expect(adapter.settings.safeParse({ ...base, subject: 'n {counter:inv}' }).success).toBe(false);
    expect(adapter.settings.safeParse({ ...base, subject: 'x {bogus}' }).success).toBe(false);
    expect(adapter.settings.safeParse({ ...base, subject: 'x } y' }).success).toBe(false);
  });
});

describe('smtp subject and error mapping (WP-406)', () => {
  it('REQ-CH-001 renders placeholders, leaves unknown values empty and strips line breaks', async () => {
    const ctx = { clock, channel: channelOf({}) };
    const f = file({ templateValues: { partner: 'ACME\r\nBcc: x@y' } });
    expect(await renderSubject('{partner}: {messageType} {time:HHmm}', f, ctx)).toBe(
      'ACME Bcc: x@y:  1630',
    );
    expect(await renderSubject('Id {artifactId}', f, ctx)).toBe(`Id ${f.artifactId}`);
    await expect(renderSubject('{counter:a}', f, ctx)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it.each([
    [{ code: 'EAUTH', responseCode: 535 }, 'CHANNEL_AUTH'],
    [{ code: 'EENVELOPE', responseCode: 550 }, 'CHANNEL_REJECTED'],
    [{ code: 'EMESSAGE', responseCode: 452 }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'ESOCKET', originalCode: 'ECONNREFUSED' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'ESOCKET', originalCode: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'CHANNEL_AUTH'],
    [{ code: 'ETLS', responseCode: 502 }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'ETIMEDOUT' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'ECONNECTION', originalCode: 'WHATEVER' }, 'CHANNEL_UNREACHABLE'],
    [new Error('odd'), 'INTERNAL'],
  ])('REQ-CON-004 maps %o to %s', (error, code) => {
    expect(toSmtpError(error).code).toBe(code);
  });
});
