import type { PeerCertificate } from 'node:tls';
import { describe, expect, it } from 'vitest';
import {
  remoteClaimKey,
  serial,
  type TwinChannel,
  type TwinDriver,
} from '../src/local/twins/driver.ts';
import { createFtpDriver, twinTlsOptions } from '../src/local/twins/ftp.ts';
import { defaultTwinDrivers } from '../src/local/twins/index.ts';
import { createSftpDriver } from '../src/local/twins/sftp.ts';
import { SetupError } from '../src/target.ts';
import { MemoryRemote, memoryFtp, memorySftp } from './twin-stubs.ts';

const HOST = 'twin.example';
const SECRET = 'twin-pass';

const sftpChannel = (remote: MemoryRemote, over: Partial<TwinChannel> = {}, settings = {}) => ({
  id: 'c1',
  code: 'partner-in',
  direction: 'in' as const,
  type: 'sftp',
  settings: {
    host: HOST,
    port: 2222,
    username: 'spur',
    hostKeys: [remote.fingerprint],
    inboundPath: '/upload/in',
    outboundPath: '/upload/out',
    ...settings,
  },
  ...over,
});

const ftpChannel = (over: Partial<TwinChannel> = {}, settings = {}): TwinChannel => ({
  id: 'c2',
  code: 'partner-out',
  direction: 'out',
  type: 'ftp',
  settings: { host: HOST, port: 2121, username: 'spur', outboundPath: 'out', ...settings },
  ...over,
});

/** Runs a step and returns its error message, checking it leaks nothing (AC7). */
async function failure(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SetupError);
  const message = (error as Error).message;
  for (const leak of [HOST, SECRET, 'upload', '/out', 'spur', 'payload']) {
    expect(message).not.toContain(leak);
  }
  return message;
}

describe('twin driver registry and claim keys (WP-314b)', () => {
  it('WP-314b the local target has drivers for localdir, sftp, ftp and ftps only', () => {
    expect(Object.keys(defaultTwinDrivers).sort()).toEqual(['ftp', 'ftps', 'localdir', 'sftp']);
    for (const factory of Object.values(defaultTwinDrivers)) {
      const driver = factory({ tenantId: 't1' });
      expect(typeof driver.claimKey).toBe('function');
      void driver.close();
    }
  });

  it('WP-314b AC5 claim keys name one remote location in one form', async () => {
    expect(remoteClaimKey('sftp', 'Twin', 22, 'u', '/upload//in/')).toBe(
      'sftp://twin:22/upload/in',
    );
    expect(remoteClaimKey('sftp', 'twin', 22, 'u', '/a/./b/../in')).toBe('sftp://twin:22/a/in');
    expect(remoteClaimKey('ftp', 'twin', 21, 'u', 'out')).toBe('ftp://twin:21/~u/out');
    const remote = new MemoryRemote();
    const sftp = createSftpDriver(memorySftp(remote));
    expect(sftp.claimKey(sftpChannel(remote))).toBe(`sftp://${HOST}:2222/upload/in`);
    expect(sftp.claimKey(sftpChannel(remote, { direction: 'out' }))).toBe(
      `sftp://${HOST}:2222/upload/out`,
    );
    // ftp and ftps on one server share its folders.
    const ftp = createFtpDriver(memoryFtp(remote).factory);
    expect(ftp.claimKey(ftpChannel())).toBe(
      ftp.claimKey(ftpChannel({ type: 'ftps' }, { tlsMode: 'explicit' })),
    );
    expect(
      ftp.claimKey(ftpChannel({ type: 'ftps' }, { port: undefined, tlsMode: 'implicit' })),
    ).toBe(`ftp://${HOST}:990/~spur/out`);
    expect(
      await failure(
        Promise.resolve().then(() => sftp.claimKey(sftpChannel(remote, {}, { host: 7 }))),
      ),
    ).toBe('channel partner-in: the sftp twin settings are invalid');
    expect(
      await failure(
        Promise.resolve().then(() =>
          sftp.claimKey(sftpChannel(remote, {}, { inboundPath: undefined })),
        ),
      ),
    ).toBe('channel partner-in: the sftp twin settings are invalid');
    expect(
      await failure(Promise.resolve().then(() => ftp.claimKey(ftpChannel({ type: 'ftps' })))),
    ).toBe('channel partner-out: the ftps twin settings are invalid');
  });

  it('WP-314b serial runs one task at a time, also after a failure', async () => {
    const run = serial();
    const order: string[] = [];
    const slow = run(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('a');
      throw new Error('a failed');
    });
    const next = run(async () => {
      order.push('b');
      return 'b';
    });
    await expect(slow).rejects.toThrow('a failed');
    expect(await next).toBe('b');
    expect(order).toEqual(['a', 'b']);
  });
});

/** The drop, list and clean behaviour every remote driver shares. */
function sharedBehaviour(
  name: string,
  make: (remote: MemoryRemote) => { driver: TwinDriver; channel: TwinChannel; folder: string },
) {
  describe(`${name} twin driver (WP-314b)`, () => {
    it('REQ-CH-002 prepare creates a missing location, drop uploads to a temporary name and renames', async () => {
      const remote = new MemoryRemote();
      const { driver, channel, folder } = make(remote);
      await driver.prepare(channel, { password: SECRET });
      expect(remote.dirs.has(folder)).toBe(true);
      await driver.drop(channel, { password: SECRET }, 'orders.edi', Buffer.from('payload'));
      const puts = remote.ops.filter((o) => o.startsWith('put') || o.startsWith('rename'));
      expect(puts[0]).toContain('.orders.edi.spur-tmp');
      expect(puts[1]).toMatch(/^rename \S*\.orders\.edi\.spur-tmp \S*\/orders\.edi$/);
      expect(String(remote.files.get(`${folder}/orders.edi`))).toBe('payload');
      expect([...remote.files.keys()]).toEqual([`${folder}/orders.edi`]);
      // One connection serves the session; close ends it.
      expect(remote.connected).toBe(1);
      await driver.close();
      expect(remote.ended).toBeGreaterThan(0);
    });

    it('REQ-ENG-006 AC3 list reads top-level files and never a temporary name; clean removes them only', async () => {
      const remote = new MemoryRemote();
      const { driver, channel, folder } = make(remote);
      remote.write(`${folder}/a.json`, '{}');
      remote.write(`${folder}/b.json`, '');
      remote.write(`${folder}/.c.json.spur-tmp`, 'partial');
      remote.write(`${folder}/sub/d.json`, '{}');
      const files = await driver.list(channel, { password: SECRET });
      expect(files.map((f) => [f.name, String(f.bytes)])).toEqual([
        ['a.json', '{}'],
        ['b.json', ''],
      ]);
      expect(remote.reads.some((r) => r.includes('spur-tmp'))).toBe(false);
      await driver.clean(channel, { password: SECRET });
      expect([...remote.files.keys()].sort()).toEqual([
        `${folder}/.c.json.spur-tmp`,
        `${folder}/sub/d.json`,
      ]);
      await driver.close();
    });

    it('AC4 a location that holds a file fails prepare with the Q-287 symptom', async () => {
      const remote = new MemoryRemote();
      const { driver, channel, folder } = make(remote);
      remote.write(`${folder}/left-over.json`, '{}');
      expect(await failure(driver.prepare(channel, { password: SECRET }))).toBe(
        `channel ${channel.code}: the twin location is not empty`,
      );
      // A temporary name alone does not count.
      remote.files.clear();
      remote.write(`${folder}/.x.spur-tmp`, 'partial');
      await driver.prepare(channel, { password: SECRET });
      await driver.close();
    });

    it('REQ-CH-006 AC6 AC7 a refused login, a missing secret or an unreachable twin fail with safe messages', async () => {
      const remote = new MemoryRemote();
      const { driver, channel } = make(remote);
      expect(await failure(driver.prepare(channel, { password: 'wrong' }))).toBe(
        `channel ${channel.code}: twin refused the login`,
      );
      expect(await failure(driver.prepare(channel, {}))).toBe(
        `channel ${channel.code}: the manifest has no secret for the twin`,
      );
      remote.failures.set(
        'connect',
        Object.assign(new Error(`connect ECONNREFUSED ${HOST}`), { code: 'ECONNREFUSED' }),
      );
      expect(await failure(driver.prepare(channel, { password: SECRET }))).toBe(
        `channel ${channel.code}: the ${channel.type} twin could not be reached`,
      );
      await driver.close();
    });

    it('Q-395 a location that cannot be created fails prepare with the question wording', async () => {
      const remote = new MemoryRemote();
      const { driver, channel } = make(remote);
      const denied = new Error(`Permission denied: ${channel.code} /upload ${SECRET}`);
      remote.failures.set('mkdir', denied);
      remote.failures.set('ensureDir', denied);
      expect(await failure(driver.prepare(channel, { password: SECRET }))).toBe(
        `channel ${channel.code}: the ${channel.type} twin failed to prepare the location`,
      );
      await driver.close();
    });

    it('AC7 a failing operation names the step only and the next one reconnects', async () => {
      const remote = new MemoryRemote();
      const { driver, channel } = make(remote);
      remote.failures.set(
        'list',
        new Error(`Permission denied: ${channel.code} /upload/out ${SECRET}`),
      );
      expect(await failure(driver.list(channel, { password: SECRET }))).toBe(
        `channel ${channel.code}: the ${channel.type} twin failed to list`,
      );
      remote.failures.delete('list');
      expect(await driver.list(channel, { password: SECRET })).toEqual([]);
      expect(remote.connected).toBe(2);
      await driver.close();
    });
  });
}

sharedBehaviour('sftp', (remote) => ({
  driver: createSftpDriver(memorySftp(remote)),
  channel: sftpChannel(remote),
  folder: '/upload/in',
}));
sharedBehaviour('ftp', (remote) => ({
  driver: createFtpDriver(memoryFtp(remote).factory),
  channel: ftpChannel(),
  folder: '/home/spur/out',
}));
sharedBehaviour('ftps', (remote) => ({
  driver: createFtpDriver(memoryFtp(remote).factory),
  channel: ftpChannel({ type: 'ftps' }, { tlsMode: 'explicit' }),
  folder: '/home/spur/out',
}));

describe('sftp twin host keys (REQ-CH-006, WP-314b AC6)', () => {
  it('AC6 a pinned host key that does not match fails before any credential is sent', async () => {
    const remote = new MemoryRemote();
    const driver = createSftpDriver(memorySftp(remote));
    const channel = sftpChannel(
      remote,
      {},
      { hostKeys: ['SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'] },
    );
    expect(await failure(driver.prepare(channel, { password: SECRET }))).toBe(
      'channel partner-in: twin host key does not match',
    );
    expect(remote.logins).toEqual([]);
    // Without a pin the runner does not even connect.
    const unpinned = sftpChannel(remote, {}, { hostKeys: [] });
    expect(await failure(driver.prepare(unpinned, { password: SECRET }))).toBe(
      'channel partner-in: the twin host key is not pinned',
    );
    expect(remote.ops.filter((o) => o.startsWith('connect'))).toHaveLength(1);
    await driver.close();
  });

  it('REQ-CH-006 a pin with or without SHA256: and padding matches; a private key is passed on', async () => {
    const remote = new MemoryRemote();
    const driver = createSftpDriver(memorySftp(remote));
    const pin = `${remote.fingerprint.replace(/^SHA256:/, '')}=`;
    const channel = sftpChannel(remote, {}, { hostKeys: [pin] });
    await driver.prepare(channel, { privateKey: 'KEY', passphrase: 'p' });
    expect(remote.logins).toEqual([{ user: 'spur', secret: 'KEY' }]);
    await driver.close();
  });

  it('WP-314b a location that is a file fails prepare', async () => {
    const remote = new MemoryRemote();
    remote.write('/upload/in', 'not a folder');
    const driver = createSftpDriver(memorySftp(remote));
    expect(await failure(driver.prepare(sftpChannel(remote), { password: SECRET }))).toBe(
      'channel partner-in: the twin location is not a folder',
    );
    await driver.close();
  });
});

describe('ftp and ftps twin sessions (WP-314b)', () => {
  it('WP-314b plain ftp, explicit and implicit ftps log in as the channel user with the right TLS', async () => {
    const remote = new MemoryRemote();
    const { factory, sessions } = memoryFtp(remote);
    const driver = createFtpDriver(factory);
    await driver.list(ftpChannel(), { password: SECRET });
    await driver.list(ftpChannel({ code: 'e', type: 'ftps' }, { tlsMode: 'explicit' }), {
      password: SECRET,
    });
    await driver.list(
      ftpChannel({ code: 'i', type: 'ftps' }, { tlsMode: 'implicit', port: undefined }),
      { password: SECRET },
    );
    // `ftp` ignores TLS settings it may carry.
    await driver.list(ftpChannel({ code: 'p' }, { tlsMode: 'explicit' }), { password: SECRET });
    expect(sessions.map((s) => [s.port, s.user, s.secure, s.secureOptions !== undefined])).toEqual([
      [2121, 'spur', false, false],
      [2121, 'spur', true, true],
      [990, 'spur', 'implicit', true],
      [2121, 'spur', false, false],
    ]);
    await driver.close();
  });

  it('REQ-CH-006 AC6 a certificate that fails validation or the pin fails with a safe message', async () => {
    const remote = new MemoryRemote();
    const driver = createFtpDriver(memoryFtp(remote).factory);
    const channel = ftpChannel({ type: 'ftps' }, { tlsMode: 'explicit' });
    remote.failures.set(
      'connect',
      Object.assign(new Error(`self-signed certificate for ${HOST}`), {
        code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      }),
    );
    expect(await failure(driver.prepare(channel, { password: SECRET }))).toBe(
      'channel partner-out: twin certificate does not match',
    );
    expect(remote.logins).toEqual([]);
    await driver.close();
  });

  it('REQ-CH-006 the TLS options check the chain, the host name and the pinned fingerprint', () => {
    const fingerprint = Array.from({ length: 32 }, () => 'AB').join(':');
    const base = {
      host: 'localhost',
      username: 'u',
      timeoutMs: 1000,
      minTlsVersion: 'TLSv1.2' as const,
      tlsMode: 'explicit' as const,
      location: 'out',
      port: 21,
    };
    const cert = (fp: string) =>
      ({
        subject: { CN: 'localhost' },
        subjectaltname: 'DNS:localhost',
        fingerprint256: fp,
      }) as unknown as PeerCertificate;
    const pinned = twinTlsOptions({
      ...base,
      caCertificate: 'PEM',
      certificateFingerprints: [fingerprint.toLowerCase()],
    });
    expect(pinned).toMatchObject({
      rejectUnauthorized: true,
      ca: 'PEM',
      minVersion: 'TLSv1.2',
      host: 'localhost',
    });
    expect(pinned.checkServerIdentity?.('localhost', cert(fingerprint))).toBeUndefined();
    expect(
      pinned.checkServerIdentity?.('localhost', cert(fingerprint.replace('AB', 'CD'))),
    ).toMatchObject({
      code: 'ERR_HOLDOUT_CERT_PIN_MISMATCH',
    });
    expect(pinned.checkServerIdentity?.('other.host', cert(fingerprint))).toBeInstanceOf(Error);
    const unpinned = twinTlsOptions(base);
    expect(unpinned.ca).toBeUndefined();
    expect(unpinned.checkServerIdentity?.('localhost', cert(fingerprint))).toBeUndefined();
  });
});
