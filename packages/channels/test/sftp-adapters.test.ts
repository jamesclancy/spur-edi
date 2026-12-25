import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, isSpurError, SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelFailure } from '../src/errors.ts';
import { tempName } from '../src/filename.ts';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createHostKeyVerifier } from '../src/sftp/host-key.ts';
import {
  createSessionHolder,
  createSftpInboundAdapter,
  createSftpOutboundAdapter,
  registerSftpChannel,
  renameRemote,
  type SftpRenameClient,
  type SftpSession,
  sftpConnectConfig,
  toSftpConnectError,
  toSftpOperationError,
  watchConnection,
} from '../src/sftp/index.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import type { IncomingFile, OutgoingFile } from '../src/types.ts';
import { createReferenceSink, createStaticSecretStore, FakeRemote } from '../testing/index.ts';
import { captureLogger, OFF, TENANT } from './helpers.ts';
import { MEMORY_FINGERPRINT, memorySftp } from './sftp-memory.ts';

const PASSWORD = 'sftp-unit-secret-password';
const OTHER_PIN = `SHA256:${Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '')}`;
const SECRET_REF = 'channel/sftp';
const CHANNEL_ID = '0190a8f0-0000-7000-8000-0000000000d1';

const connection = { host: 'sftp.invalid', username: 'spur', hostKeys: [MEMORY_FINGERPRINT] };

function setup(password = PASSWORD) {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const remote = new FakeRemote({ clock, password });
  const { connect, stats } = memorySftp(remote);
  return { clock, remote, connect, stats };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function channel(direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: `sftp-${direction}`,
    name: 'SFTP',
    direction,
    type: 'sftp',
    settings: settings as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

function outgoing(filename: string, bytes: Uint8Array): OutgoingFile {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a9',
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

describe('sftp settings', () => {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerSftpChannel(registry, OFF);

  it('REQ-CH-006 settings without hostKeys are rejected with CONFIG_INVALID', () => {
    for (const direction of ['in', 'out'] as const) {
      const path = direction === 'in' ? { inboundPath: '/in' } : { outboundPath: '/out' };
      expect(() =>
        registry.parseSettings('sftp', direction, { host: 'h', username: 'u', ...path }),
      ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
      expect(() =>
        registry.parseSettings('sftp', direction, {
          host: 'h',
          username: 'u',
          hostKeys: [],
          ...path,
        }),
      ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    }
  });

  it('REQ-CH-006 a host key that is not an OpenSSH SHA256 fingerprint is rejected', () => {
    expect(() =>
      registry.parseSettings('sftp', 'in', {
        ...connection,
        hostKeys: ['MD5:12:34'],
        inboundPath: '/in',
      }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });

  it('REQ-CH-004 a secret in the settings is rejected', () => {
    expect(() =>
      registry.parseSettings('sftp', 'out', { ...connection, outboundPath: '/o', password: 'x' }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });

  it('section 11 sftp registers in both directions with defaults', () => {
    expect(registry.types()).toEqual([{ type: 'sftp', directions: ['in', 'out'] }]);
    expect(registry.parseSettings('sftp', 'out', { ...connection, outboundPath: '/o' })).toEqual({
      ...connection,
      outboundPath: '/o',
      port: 22,
      connectTimeoutMs: 20_000,
      operationTimeoutMs: 60_000,
      supportsRename: true,
    });
    expect(
      registry.parseSettings('sftp', 'in', { ...connection, inboundPath: '/i' }),
    ).toMatchObject({ port: 22, postAction: 'leave', minAgeSeconds: 60 });
    expect(registry.secretFields('sftp').map((f) => [f.name, f.required])).toEqual([
      ['password', false],
      ['privateKey', false],
      ['passphrase', false],
    ]);
  });

  it('REQ-CH-004 connecting without a password or private key fails with CONFIG_INVALID', () => {
    const settings = { ...connection, port: 22, connectTimeoutMs: 1000, operationTimeoutMs: 1000 };
    const verifier = createHostKeyVerifier(settings.hostKeys);
    expect(() => sftpConnectConfig(settings, {}, verifier)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    const config = sftpConnectConfig(settings, { privateKey: 'k', passphrase: 'p' }, verifier);
    expect(config).toMatchObject({ privateKey: 'k', passphrase: 'p', readyTimeout: 1000 });
    expect(config).not.toHaveProperty('password');
  });
});

describe('sftp adapters over a memory session', () => {
  function inbound(settings: Record<string, unknown> = {}, idleCloseMs = 0) {
    const env = setup();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerSftpChannel(registry, { ...OFF, connect: env.connect, idleCloseMs });
    const tracking = createMemoryTrackingStore({ clock: env.clock });
    const blobs = new MemoryBlobStore({ clock: env.clock });
    const logger = captureLogger();
    const ch = channel('in', { ...connection, inboundPath: 'in', minAgeSeconds: 0, ...settings });
    const referenceSink = () => createReferenceSink({ blobs, tracking, clock: env.clock });
    const poll = (sink = referenceSink()) =>
      pollChannel(ch, {
        tenantId: TENANT,
        registry,
        secrets: createStaticSecretStore({ [SECRET_REF]: { password: PASSWORD } }),
        state: createChannelStateStore(tracking, env.clock, TENANT),
        sink,
        clock: env.clock,
        logger,
        runId: '0190a8f0-0000-7000-8000-0000000000e1',
      });
    return { ...env, registry, logger, ch, poll, referenceSink };
  }

  /** The reference sink with `before` awaited ahead of each receive. */
  function sinkWith(env: ReturnType<typeof inbound>, before: (file: IncomingFile) => unknown) {
    const sink = env.referenceSink();
    return {
      received: sink.received,
      receive: async (...args: Parameters<typeof sink.receive>) => {
        await before(args[2]);
        return sink.receive(...args);
      },
    } as never;
  }

  /** One turn of the event loop; `setImmediate` is left real when timers are faked. */
  const macrotask = () => new Promise((resolve) => setImmediate(resolve));

  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-CH-006 an unknown host key fails test and poll with CHANNEL_AUTH before authenticating', async () => {
    const env = inbound({ hostKeys: [OTHER_PIN] });
    const tested = await testChannel(env.ch, {
      registry: env.registry,
      secrets: createStaticSecretStore({ [SECRET_REF]: { password: PASSWORD } }),
      clock: env.clock,
    });
    expect(tested).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    env.remote.put('in/a.edi', new Uint8Array([1]));
    const polled = await env.poll();
    expect(polled.errorCode).toBe('CHANNEL_AUTH');
    expect(env.stats.authAttempts).toBe(0);
    expect(env.remote.connections).toBe(0);

    const adapter = createSftpInboundAdapter({ ...OFF, connect: env.connect });
    const settings = env.registry.parseSettings('sftp', 'in', env.ch.settings);
    const error = await adapter.test(settings as never, { password: PASSWORD }).catch((e) => e);
    expect(error).toBeInstanceOf(SpurError);
    expect(error.details).toEqual({ failure: 'host-key', offeredFingerprint: MEMORY_FINGERPRINT });
  });

  // The idle close runs on a real timer, so a busy runner that lets idleCloseMs pass between
  // two steps of the poll reconnects (Q-098). The idle timer is faked here: the test, not the
  // runner's load, decides when idleCloseMs has passed.
  it('REQ-CH-002 one poll lists, downloads and deletes over one connection and closes it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const env = inbound({ postAction: 'delete' }, 50);
    for (const name of ['a.edi', 'b.edi', 'c.edi'])
      env.remote.put(`in/${name}`, new Uint8Array([1]));
    env.remote.put('in/sub/nested.edi', new Uint8Array([2]));
    // A slow sink: real event-loop turns pass between the steps of the poll.
    const result = await env.poll(sinkWith(env, macrotask));
    expect(result).toMatchObject({ received: 3, failed: 0 });
    expect(env.stats.connects).toBe(1);
    expect(env.stats.open).toBe(1);
    await vi.advanceTimersByTimeAsync(49);
    expect(env.stats.open).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await macrotask();
    expect(env.stats.open).toBe(0);
    expect(env.stats.connects).toBe(1);
    expect(env.remote.list('in')).toEqual([]);
    expect(env.remote.list('in/sub')).toEqual(['in/sub/nested.edi']);
  });

  it('REQ-CH-002 Q-098 a pause of idleCloseMs inside a poll closes the connection and the next step reconnects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const env = inbound({ postAction: 'delete' }, 50);
    for (const name of ['a.edi', 'b.edi']) env.remote.put(`in/${name}`, new Uint8Array([1]));
    // The pause between the listing and the first download that a loaded CI runner produced.
    let pause: Promise<void> | undefined;
    let openAfterPause: number | undefined;
    const sink = sinkWith(env, () => {
      pause ??= (async () => {
        await vi.advanceTimersByTimeAsync(50);
        await macrotask();
        openAfterPause = env.stats.open;
      })();
      return pause;
    });
    const result = await env.poll(sink);
    expect(openAfterPause).toBe(0);
    expect(result).toMatchObject({ received: 2, failed: 0 });
    expect(env.stats.connects).toBe(2);
    await vi.advanceTimersByTimeAsync(50);
    await macrotask();
    expect(env.stats.open).toBe(0);
    expect(env.remote.list('in')).toEqual([]);
  });

  it('REQ-CH-002 the remote file is untouched when the sink rejects', async () => {
    const env = inbound({ postAction: 'delete' });
    env.remote.put('in/keep.edi', new Uint8Array([1, 2, 3]));
    const result = await env.poll({
      received: [],
      receive: async () => {
        throw new SpurError('INTERNAL', 'sink down');
      },
    } as never);
    expect(result).toMatchObject({ received: 0, failed: 1 });
    expect(env.remote.read('in/keep.edi')).toEqual(new Uint8Array([1, 2, 3]));
    expect(env.remote.log).toEqual([]);
    await tick();
    expect(env.stats.open).toBe(0);
  });

  describe('temporary upload names (WP-415)', () => {
    const TEMP = tempName('orders.edi');

    it('REQ-CH-002 an sftp poll skips a temporary upload name (AC1)', async () => {
      const env = inbound();
      env.remote.put(`in/${TEMP}`, new Uint8Array([1]));
      env.remote.put('in/orders2.edi', new Uint8Array([2]));
      const sink = env.referenceSink();
      const result = await env.poll(sink);
      expect(sink.received.map((r) => r.filename)).toEqual(['orders2.edi']);
      expect(result).toMatchObject({
        received: 1,
        failed: 0,
        skipped: { filtered: 0, remembered: 0, unstable: 0, limit: 0 },
      });
      const done = env.logger.lines.find((l) => l.message === 'channel.poll.done');
      expect(done?.data).toMatchObject({
        received: 1,
        skipped: { filtered: 0, remembered: 0, unstable: 0, limit: 0 },
      });
    });

    it('REQ-CH-002 an sftp poll picks up the renamed file under the stability rule (AC3)', async () => {
      const env = inbound({ minAgeSeconds: 3600 });
      env.remote.put(`in/${TEMP}`, new Uint8Array([1, 2]));
      expect(await env.poll()).toMatchObject({ received: 0, skipped: { unstable: 0 } });
      env.remote.rename(`in/${TEMP}`, 'in/orders.edi');
      // First sighting of the final name, too young: unstable; unchanged next time: received.
      expect(await env.poll()).toMatchObject({ received: 0, skipped: { unstable: 1 } });
      const sink = env.referenceSink();
      expect(await env.poll(sink)).toMatchObject({ received: 1, skipped: { unstable: 0 } });
      expect(sink.received.map((r) => r.filename)).toEqual(['orders.edi']);
    });

    it.each([{ postAction: 'delete' }, { postAction: 'move', moveTo: 'done' }])(
      'REQ-CH-002 an sftp post-action $postAction leaves the temporary file (AC4)',
      async (s) => {
        const env = inbound(s);
        env.remote.put(`in/${TEMP}`, new Uint8Array([1]));
        env.remote.put('in/orders2.edi', new Uint8Array([2]));
        expect(await env.poll()).toMatchObject({ received: 1, failed: 0 });
        expect(env.remote.list('in')).toEqual([`in/${TEMP}`]);
        expect(env.remote.log.every((op) => !JSON.stringify(op).includes('spur-tmp'))).toBe(true);
      },
    );

    it('REQ-CH-002 an sftp poll still takes names that only resemble a temporary name (AC5)', async () => {
      const env = inbound();
      for (const name of ['orders.spur-tmp', '..spur-tmp'])
        env.remote.put(`in/${name}`, new Uint8Array([1]));
      const sink = env.referenceSink();
      expect(await env.poll(sink)).toMatchObject({ received: 2 });
      expect(sink.received.map((r) => r.filename).sort()).toEqual([
        '..spur-tmp',
        'orders.spur-tmp',
      ]);
    });
  });

  it('REQ-CH-002 afterStore for a file from elsewhere opens and closes its own connection', async () => {
    const env = setup();
    env.remote.put('in/x.edi', new Uint8Array([1]));
    const adapter = createSftpInboundAdapter({ ...OFF, connect: env.connect });
    const s = createChannelRegistry(createChannelSettingsRegistry());
    s.registerInbound(adapter);
    const settings = s.parseSettings('sftp', 'in', {
      ...connection,
      inboundPath: 'in',
      postAction: 'move',
      moveTo: 'done',
    });
    const file = { remoteId: 'in/x.edi', name: 'x.edi', open: async () => Readable.from([]) };
    await adapter.afterStore?.(file, settings as never, { password: PASSWORD });
    await adapter.afterStore?.(file, { ...settings, postAction: 'leave' } as never, {});
    expect(env.remote.list('done')).toEqual(['done/x.edi']);
    expect(env.stats.connects).toBe(1);
    await tick();
    expect(env.stats.open).toBe(0);
  });

  it('REQ-CH-005 a dropped connection during the poll gives CHANNEL_UNREACHABLE', async () => {
    const env = inbound();
    env.stats.beforeOp = () => {
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    };
    const result = await env.poll();
    expect(result.errorCode).toBe('CHANNEL_UNREACHABLE');
    await tick();
    expect(env.stats.open).toBe(0);
  });

  describe('outbound', () => {
    function outbound(settings: Record<string, unknown> = {}) {
      const env = setup();
      const adapter = createSftpOutboundAdapter({ ...OFF, connect: env.connect });
      const registry = createChannelRegistry(createChannelSettingsRegistry());
      registry.registerOutbound(adapter);
      const ch = channel('out', { ...connection, outboundPath: 'out', ...settings });
      const parsed = registry.parseSettings('sftp', 'out', ch.settings);
      const logger = captureLogger();
      const send = (file: OutgoingFile) =>
        adapter.send(
          {
            tenantId: TENANT,
            channel: ch,
            runId: 'r',
            clock: env.clock,
            logger,
            signal: new AbortController().signal,
          },
          file,
          parsed as never,
          { password: PASSWORD },
        );
      return { ...env, send, logger };
    }

    it('REQ-CH-001 supportsRename false writes the final name directly', async () => {
      const env = outbound({ supportsRename: false });
      const receipt = await env.send(outgoing('A.edi', new Uint8Array([1, 2])));
      expect(receipt).toMatchObject({ remoteName: 'A.edi', remoteId: 'out/A.edi', bytes: 2 });
      expect(env.remote.log).toEqual([{ op: 'write', path: 'out/A.edi' }]);
      expect(env.stats.open).toBe(0);
    });

    it('REQ-ENG-006 an existing final name of another size is replaced through the temporary name', async () => {
      const env = outbound();
      env.remote.put('out/B.edi', new Uint8Array([9]));
      const receipt = await env.send(outgoing('B.edi', new Uint8Array([1, 2, 3])));
      expect(receipt.alreadyPresent).toBeUndefined();
      expect(env.remote.read('out/B.edi')).toEqual(new Uint8Array([1, 2, 3]));
      expect(env.remote.read(`out/${tempName('B.edi')}`)).toBeUndefined();
    });

    it('REQ-ENG-006 a repeat send is skipped, logged without payload and the connection closed', async () => {
      const env = outbound();
      const bytes = new Uint8Array([5, 6, 7]);
      await env.send(outgoing('C.edi', bytes));
      const second = await env.send({ ...outgoing('C.edi', bytes), mayHaveSent: true });
      expect(second).toMatchObject({ alreadyPresent: true, bytes: 0 });
      expect(env.stats.connects).toBe(2);
      expect(env.stats.open).toBe(0);
      expect(env.logger.lines.map((l) => l.message)).toEqual(['channel.send.already_present']);
    });

    it('REQ-CH-005 a refused write gives CHANNEL_REJECTED and still closes the connection', async () => {
      const env = outbound();
      env.remote.failure = null;
      env.stats.beforeOp = (op) => {
        if (op === 'write') throw toSftpOperationError(Object.assign(new Error('x'), { code: 3 }));
      };
      await expect(env.send(outgoing('D.edi', new Uint8Array([1])))).rejects.toMatchObject({
        code: 'CHANNEL_REJECTED',
      });
      expect(env.stats.open).toBe(0);
    });
  });
});

describe('sftp error mapping', () => {
  it('REQ-CH-005 classifies connect failures with fixed messages', () => {
    const cases: [unknown, string][] = [
      [new Error('All configured authentication methods failed'), 'CHANNEL_AUTH'],
      [Object.assign(new Error('x'), { code: 'ERR_BAD_AUTH' }), 'CHANNEL_AUTH'],
      [new Error('Timed out while waiting for handshake'), 'CHANNEL_UNREACHABLE'],
      [new Error('getConnection: Connection lost before handshake'), 'CHANNEL_UNREACHABLE'],
      [
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        'CHANNEL_UNREACHABLE',
      ],
      [new Error('Cannot parse privateKey: Unsupported key format'), 'CONFIG_INVALID'],
      [new Error('something odd at host secret.example'), 'INTERNAL'],
    ];
    for (const [error, code] of cases) {
      const mapped = toSftpConnectError(error);
      expect(mapped.code).toBe(code);
      expect(mapped.message).not.toContain('secret.example');
    }
    const passthrough = new SpurError('CONFIG_INVALID', 'x');
    expect(toSftpConnectError(passthrough)).toBe(passthrough);
  });

  it('REQ-CH-006 a refused host key wins over the error ssh2 reports', () => {
    const verifier = createHostKeyVerifier([OTHER_PIN]);
    expect(verifier.verify(Buffer.from('k'))).toBe(false);
    const mapped = toSftpConnectError(new Error('Host denied (verification failed)'), verifier);
    expect(mapped).toMatchObject({ code: 'CHANNEL_AUTH', details: { failure: 'host-key' } });
  });

  it('REQ-CH-005 classifies operation failures', () => {
    expect(toSftpOperationError(Object.assign(new Error('p'), { code: 'EACCES' })).code).toBe(
      'CHANNEL_REJECTED',
    );
    expect(toSftpOperationError(new Error('list: Unexpected close event')).code).toBe(
      'CHANNEL_UNREACHABLE',
    );
    expect(toSftpOperationError(new ChannelFailure('timeout')).code).toBe('CHANNEL_UNREACHABLE');
    // ssh2 answers every pending request with this, and no code, when the connection drops.
    expect(toSftpOperationError(new Error('No response from server'))).toMatchObject({
      code: 'CHANNEL_UNREACHABLE',
      details: { failure: 'reset' },
    });
    expect(toSftpOperationError(new Error('No such file')).code).toBe('INTERNAL');
  });

  it('REQ-CH-005 watchConnection settles waiters when the SSH connection closes', async () => {
    const ssh = new EventEmitter();
    const watch = watchConnection(ssh);
    const early: string[] = [];
    watch.onLost(() => early.push('early'));
    const unsubscribe = watch.onLost(() => early.push('unsubscribed'));
    expect(watch.listenerCount()).toBe(2);
    unsubscribe();
    expect(watch.listenerCount()).toBe(1);
    expect(watch.isLost()).toBe(false);
    ssh.emit('close');
    expect(watch.isLost()).toBe(true);
    expect(early).toEqual(['early']);
    await expect(watch.lost).rejects.toMatchObject({ kind: 'reset' });
    const late: string[] = [];
    watch.onLost(() => late.push('late'));
    expect(late).toEqual(['late']);
  });
});

/** A rename client whose posixRename fails as given; records every call. */
function renameClient(posixFailure?: Error) {
  const calls: string[] = [];
  const client: SftpRenameClient = {
    posixRename: async (from, to) => {
      calls.push(`posixRename:${from}->${to}`);
      if (posixFailure !== undefined) throw posixFailure;
    },
    rename: async (from, to) => {
      calls.push(`rename:${from}->${to}`);
    },
    delete: async (path) => {
      calls.push(`delete:${path}`);
    },
  };
  return { client, calls };
}

describe('sftp rename with overwrite', () => {
  it('REQ-CH-002 REQ-ENG-006 replaces the target atomically through posix-rename', async () => {
    const { client, calls } = renameClient();
    await renameRemote(client, '/in/a.edi', '/done/a.edi', true);
    expect(calls).toEqual(['posixRename:/in/a.edi->/done/a.edi']);
  });

  it('REQ-CH-002 REQ-ENG-006 falls back to delete then rename only when posix-rename is unsupported', async () => {
    const { client, calls } = renameClient(
      new Error('Server does not support this extended request'),
    );
    await renameRemote(client, '/in/a.edi', '/done/a.edi', true);
    expect(calls).toEqual([
      'posixRename:/in/a.edi->/done/a.edi',
      'delete:/done/a.edi',
      'rename:/in/a.edi->/done/a.edi',
    ]);
  });

  it('REQ-CH-002 REQ-ENG-006 a missing source leaves the target in place and throws', async () => {
    // ssh2-sftp-client reports SFTP status NO_SUCH_FILE (2) with the status as code.
    const gone = Object.assign(new Error('_posixRename: No such file From: /in/a.edi'), {
      code: 2,
    });
    const { client, calls } = renameClient(gone);
    const error = await renameRemote(client, '/in/a.edi', '/done/a.edi', true).catch(
      (e: unknown) => e,
    );
    expect(isSpurError(error)).toBe(true);
    expect((error as SpurError).message).not.toContain('/in/a.edi');
    expect(calls).toEqual(['posixRename:/in/a.edi->/done/a.edi']);
  });

  it('REQ-CH-002 REQ-ENG-006 permission denied leaves the target in place and throws CHANNEL_REJECTED', async () => {
    const denied = Object.assign(new Error('_posixRename: Permission denied'), { code: 3 });
    const { client, calls } = renameClient(denied);
    await expect(renameRemote(client, '/in/a.edi', '/done/a.edi', true)).rejects.toMatchObject({
      code: 'CHANNEL_REJECTED',
    });
    expect(calls).toEqual(['posixRename:/in/a.edi->/done/a.edi']);
  });

  it('REQ-CH-002 a dropped connection leaves the target in place and throws CHANNEL_UNREACHABLE', async () => {
    const { client, calls } = renameClient(new Error('posixRename: No SFTP connection available'));
    await expect(renameRemote(client, '/in/a.edi', '/done/a.edi', true)).rejects.toMatchObject({
      code: 'CHANNEL_UNREACHABLE',
    });
    expect(calls).toEqual(['posixRename:/in/a.edi->/done/a.edi']);
  });

  it('REQ-CH-002 without overwrite renames plainly', async () => {
    const { client, calls } = renameClient();
    await renameRemote(client, '/in/a.edi', '/done/a.edi', false);
    expect(calls).toEqual(['rename:/in/a.edi->/done/a.edi']);
  });
});

describe('sftp session holder', () => {
  function sessions() {
    const made: { ended: boolean }[] = [];
    const open = async (): Promise<SftpSession> => {
      const state = { ended: false };
      made.push(state);
      return {
        list: async () => [],
        stat: async () => undefined,
        read: () => Readable.from([Buffer.from('x')]),
        write: async () => {},
        rename: async () => {},
        delete: async () => {},
        end: async () => {
          state.ended = true;
        },
      };
    };
    return { made, open };
  }

  it('REQ-CH-002 shares one connection between uses and closes it when idle', async () => {
    const { made, open } = sessions();
    const holder = createSessionHolder(open, 0);
    await Promise.all([holder.use(async () => 1), holder.use(async () => 2)]);
    const stream = await holder.read('/a');
    await tick();
    expect(made).toEqual([{ ended: false }]);
    stream.resume();
    await new Promise((resolve) => stream.once('close', resolve));
    await tick();
    expect(made).toEqual([{ ended: true }]);
  });

  it('REQ-CH-005 a transport failure closes the connection; a refused file does not', async () => {
    const { made, open } = sessions();
    const holder = createSessionHolder(open, 60_000);
    await expect(
      holder.use(async () => {
        throw new SpurError('CHANNEL_REJECTED', 'no');
      }),
    ).rejects.toThrow();
    expect(made).toEqual([{ ended: false }]);
    await expect(
      holder.use(async () => {
        throw new SpurError('CHANNEL_UNREACHABLE', 'gone');
      }),
    ).rejects.toThrow();
    await tick();
    expect(made).toEqual([{ ended: true }]);
    await holder.use(async () => 3);
    expect(made).toHaveLength(2);
    holder.close();
    await tick();
    expect(made[1]?.ended).toBe(true);
  });

  it('REQ-CH-005 a failed connect is not cached', async () => {
    let calls = 0;
    const holder = createSessionHolder(async () => {
      calls++;
      throw new SpurError('CHANNEL_UNREACHABLE', 'down');
    }, 0);
    await expect(holder.read('/a')).rejects.toSatisfy(isSpurError);
    await expect(holder.use(async () => 1)).rejects.toSatisfy(isSpurError);
    expect(calls).toBe(2);
  });
});
