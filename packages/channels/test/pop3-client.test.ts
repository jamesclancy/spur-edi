import { afterEach, describe, expect, it } from 'vitest';
import { toChannelError } from '../src/errors.ts';
import { connectPop3, type Pop3Options } from '../src/pop3/client.ts';
import { type Pop3Stub, type Pop3StubOptions, startPop3Stub } from './pop3-stub.ts';
import { testCertificate } from './tls-cert.ts';

let stub: Pop3Stub | undefined;
afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

async function start(options: Pop3StubOptions) {
  stub = await startPop3Stub(options);
  const client: Pop3Options = {
    host: '127.0.0.1',
    port: stub.port,
    security: options.security,
    tls: { host: '127.0.0.1', ca: testCertificate().cert, minVersion: 'TLSv1.2' },
    timeoutMs: 2_000,
    maxReplyBytes: 1024 * 1024,
  };
  return { stub, client };
}

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return toChannelError(error).code;
  }
  return 'none';
};

describe('pop3 client (WP-406, RFC 1939)', () => {
  for (const security of ['tls', 'starttls'] as const) {
    it(`REQ-CH-002 lists, retrieves dot-stuffed messages and deletes on QUIT over ${security}`, async () => {
      const { stub, client } = await start({ security });
      const tricky = Buffer.from('Subject: x\r\n\r\n.leading dot\r\n..two\r\n.\r\nend', 'latin1');
      stub.messages.set('uid-a', tricky);
      const plain = Buffer.from('Subject: y\r\n\r\nbody\r\n');
      stub.messages.set('uid-b', plain);
      const session = await connectPop3(client, 'spur', 'pw');
      expect(await session.stat()).toEqual({ count: 2, size: tricky.length + plain.length });
      expect(await session.uidl()).toEqual([
        { number: 1, uid: 'uid-a' },
        { number: 2, uid: 'uid-b' },
      ]);
      expect(await session.list()).toEqual([
        { number: 1, size: tricky.length },
        { number: 2, size: plain.length },
      ]);
      expect((await session.retr(1)).toString('latin1')).toBe(`${tricky.toString('latin1')}\r\n`);
      expect((await session.retr(2)).toString()).toBe('Subject: y\r\n\r\nbody\r\n');
      await session.dele(1);
      await session.quit();
      expect([...stub.messages.keys()]).toEqual(['uid-b']);
      expect(stub.commands).toContain('PASS');
      expect(stub.commands.join(' ')).not.toContain('pw');
    });
  }

  it('REQ-CH-002 an empty maildrop lists nothing; close without QUIT keeps deletions unapplied', async () => {
    const { stub, client } = await start({ security: 'tls' });
    const empty = await connectPop3(client, 'spur', 'pw');
    expect(await empty.uidl()).toEqual([]);
    await empty.quit();
    stub.messages.set('uid-a', Buffer.from('a\r\n'));
    const session = await connectPop3(client, 'spur', 'pw');
    await session.dele(1);
    session.close();
    expect([...stub.messages.keys()]).toEqual(['uid-a']);
  });

  it('REQ-CH-002 a refused command fails as CHANNEL_REJECTED', async () => {
    const { client } = await start({ security: 'tls' });
    const session = await connectPop3(client, 'spur', 'pw');
    expect(await codeOf(session.retr(9))).toBe('CHANNEL_REJECTED');
    expect(await codeOf(session.dele(9))).toBe('CHANNEL_REJECTED');
    session.close();
  });

  it('REQ-CH-005 wrong credentials fail with CHANNEL_AUTH', async () => {
    const { client } = await start({ security: 'tls' });
    expect(await codeOf(connectPop3(client, 'spur', 'wrong'))).toBe('CHANNEL_AUTH');
    expect(await codeOf(connectPop3(client, 'spur', 'pw\r\nSTAT'))).toBe('CHANNEL_AUTH');
  });

  it('REQ-SEC-004 STLS refused by the server fails before credentials are sent', async () => {
    const { stub, client } = await start({ security: 'starttls', noStls: true });
    expect(await codeOf(connectPop3(client, 'spur', 'pw'))).toBe('CHANNEL_UNREACHABLE');
    expect(stub.commands).toEqual(['STLS']);
  });

  it('REQ-SEC-004 bytes after the STLS reply fail the connection before TLS and credentials', async () => {
    const injected = '+OK injected-user\r\n+OK injected-pass\r\n+OK\r\n1 FORGED\r\n.\r\n';
    const { stub, client } = await start({ security: 'starttls', stlsInjection: injected });
    let failure: unknown;
    try {
      const session = await connectPop3(client, 'spur', 'pw');
      session.close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();
    const error = toChannelError(failure);
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(error.details).toEqual({ failure: 'tls' });
    expect(stub.commands).toEqual(['STLS']);
  });

  it('REQ-SEC-004 an untrusted certificate fails with CHANNEL_AUTH', async () => {
    const { client } = await start({ security: 'tls' });
    const untrusted = { ...client, tls: { host: '127.0.0.1', minVersion: 'TLSv1.2' as const } };
    expect(await codeOf(connectPop3(untrusted, 'spur', 'pw'))).toBe('CHANNEL_AUTH');
  });

  it('REQ-CH-005 a silent server times out and a closed port is unreachable', async () => {
    const { client } = await start({ security: 'starttls', silent: true });
    expect(await codeOf(connectPop3({ ...client, timeoutMs: 200 }, 'spur', 'pw'))).toBe(
      'CHANNEL_UNREACHABLE',
    );
    await stub?.close();
    stub = undefined;
    expect(await codeOf(connectPop3(client, 'spur', 'pw'))).toBe('CHANNEL_UNREACHABLE');
  });

  it('REQ-CON-003 a reply over the size limit fails as CHANNEL_REJECTED', async () => {
    const { stub, client } = await start({ security: 'tls' });
    stub.messages.set('big', Buffer.alloc(4096, 'a'));
    const session = await connectPop3({ ...client, maxReplyBytes: 1024 }, 'spur', 'pw');
    expect(await codeOf(session.retr(1))).toBe('CHANNEL_REJECTED');
  });
});
