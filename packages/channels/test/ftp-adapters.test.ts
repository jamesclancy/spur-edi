import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { tempName } from '../src/filename.ts';
import {
  type FtpsInboundSettings,
  type FtpsOutboundSettings,
  registerFtpChannels,
} from '../src/ftp/index.ts';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import type { ReceiveSink } from '../src/sink.ts';
import { createChannelStateStore } from '../src/state.ts';
import type { ChannelCtx, OutgoingFile } from '../src/types.ts';
import { createReferenceSink, createStaticSecretStore, readAll } from '../testing/index.ts';
import { StubFtpError, StubFtpServer } from './ftp-stub.ts';
import { bytes, captureLogger, OFF, runId, SECRET_REF, TENANT } from './helpers.ts';

const PASSWORD = 'stub-pass';
const OLD = new Date('2026-06-01T09:00:00Z');

function setup(type: 'ftp' | 'ftps' = 'ftp') {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const server = new StubFtpServer();
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  const adapters = registerFtpChannels(registry, { ...OFF, clientFactory: server.factory });
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const logger = captureLogger();
  const tls: Record<string, string> = type === 'ftps' ? { tlsMode: 'explicit' } : {};
  const channel = (settings: Record<string, unknown> = {}): CompiledChannel => ({
    id: '0190a8f0-0000-7000-8000-0000000000c1',
    code: 'ftp-in',
    name: 'FTP in',
    direction: 'in',
    type,
    settings: { host: 'localhost', username: 'spur', inboundPath: '/in', ...tls, ...settings },
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  });
  let run = 0;
  const poll = (settings: Record<string, unknown>, over: { sink?: ReceiveSink } = {}) =>
    pollChannel(channel(settings), {
      tenantId: TENANT,
      registry,
      secrets: createStaticSecretStore({ [SECRET_REF]: { password: PASSWORD } }),
      state: createChannelStateStore(tracking, clock, TENANT),
      sink: over.sink ?? sink,
      clock,
      logger,
      runId: runId(++run),
    });
  const ctx: ChannelCtx = {
    tenantId: TENANT,
    channel: { ...channel(), direction: 'out' },
    runId: runId(99),
    clock,
    logger,
    signal: new AbortController().signal,
  };
  const outSettings = (over: Record<string, unknown> = {}) =>
    registry.parseSettings(type, 'out', {
      host: 'localhost',
      username: 'spur',
      outboundPath: '/out',
      ...tls,
      ...over,
    }) as FtpsOutboundSettings;
  return { clock, server, registry, adapters, sink, blobs, poll, ctx, outSettings, logger };
}

function outgoing(filename: string, content: Uint8Array): OutgoingFile {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
    filename,
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    open: async () => Readable.from([Buffer.from(content)]),
  };
}

describe('ftp inbound with a stubbed client (REQ-CH-002)', () => {
  it('REQ-CH-002 lists files only, downloads each over its own session and deletes after store', async () => {
    const s = setup();
    s.server.files.set('/in/a.edi', { bytes: bytes('AAA'), modifiedAt: OLD });
    s.server.files.set('/in/sub/x.edi', { bytes: bytes('X'), modifiedAt: OLD });
    const result = await s.poll({ minAgeSeconds: 0, postAction: 'delete' });
    expect(result).toMatchObject({ status: 'ran', received: 1, failed: 0 });
    expect(s.sink.received.map((r) => r.filename)).toEqual(['a.edi']);
    expect(await readAll(await s.blobs.get(s.sink.received[0]?.blobKey ?? ''))).toEqual(
      bytes('AAA'),
    );
    expect(s.server.files.has('/in/a.edi')).toBe(false);
    expect(s.server.files.has('/in/sub/x.edi')).toBe(true);
    expect(s.server.opened).toBe(3);
    expect(s.server.closed).toBe(3);
  });

  it('REQ-CH-002 a file still being written is skipped until stable', async () => {
    const s = setup();
    s.server.files.set('/in/g.edi', {
      bytes: bytes('AB'),
      modifiedAt: new Date('2026-06-01T09:59:50Z'),
    });
    const settings = { minAgeSeconds: 3600, postAction: 'delete' };
    expect(await s.poll(settings)).toMatchObject({ received: 0, skipped: { unstable: 1 } });
    s.server.files.set('/in/g.edi', {
      bytes: bytes('ABCD'),
      modifiedAt: new Date('2026-06-01T09:59:55Z'),
    });
    expect(await s.poll(settings)).toMatchObject({ received: 0, skipped: { unstable: 1 } });
    expect(s.server.calls.filter((c) => c.startsWith('downloadTo'))).toEqual([]);
    expect(await s.poll(settings)).toMatchObject({ received: 1 });
    expect(s.server.files.has('/in/g.edi')).toBe(false);
  });

  it('REQ-CH-002 post-actions run only after the sink resolves', async () => {
    const s = setup();
    s.server.files.set('/in/m.edi', { bytes: bytes('M'), modifiedAt: OLD });
    const order: string[] = [];
    const sink: ReceiveSink = {
      async receive(...args) {
        const r = await s.sink.receive(...args);
        order.push(`stored:${s.server.calls.filter((c) => c.startsWith('rename')).length}`);
        return r;
      },
    };
    await s.poll({ minAgeSeconds: 0, postAction: 'move', moveTo: '/done' }, { sink });
    expect(order).toEqual(['stored:0']);
    expect(s.server.calls).toContain('rename:/in/m.edi->/done/m.edi');
    expect(s.server.files.has('/done/m.edi')).toBe(true);
  });

  it('REQ-CH-002 the remote file is untouched when the sink rejects', async () => {
    const s = setup();
    s.server.files.set('/in/r.edi', { bytes: bytes('R'), modifiedAt: OLD });
    s.sink.failNext = new Error('store failed');
    const result = await s.poll({ minAgeSeconds: 0, postAction: 'delete' });
    expect(result).toMatchObject({ received: 0, failed: 1 });
    expect(s.server.files.get('/in/r.edi')?.bytes).toEqual(bytes('R'));
    expect(s.server.calls.some((c) => c.startsWith('remove') || c.startsWith('rename'))).toBe(
      false,
    );
  });

  it('REQ-CH-002 leave neither deletes nor renames, and a failed download fails the file', async () => {
    const s = setup();
    s.server.files.set('/in/l.edi', { bytes: bytes('L'), modifiedAt: OLD });
    expect(await s.poll({ minAgeSeconds: 0 })).toMatchObject({ received: 1 });
    expect(s.server.files.has('/in/l.edi')).toBe(true);
    s.server.files.set('/in/f.edi', { bytes: bytes('F'), modifiedAt: OLD });
    s.server.failOn('downloadTo', new StubFtpError(550));
    const result = await s.poll({ minAgeSeconds: 0, postAction: 'delete' });
    expect(result).toMatchObject({ received: 0, failed: 1, errorCode: 'CHANNEL_REJECTED' });
    expect(s.server.files.has('/in/f.edi')).toBe(true);
  });

  it('REQ-CH-005 a wrong password fails the poll with CHANNEL_AUTH', async () => {
    const s = setup('ftps');
    s.server.password = 'other';
    expect(await s.poll({ minAgeSeconds: 0 })).toMatchObject({ errorCode: 'CHANNEL_AUTH' });
  });

  it('REQ-CH-005 test lists the inbound folder', async () => {
    const s = setup('ftps');
    const settings = s.registry.parseSettings('ftps', 'in', {
      host: 'localhost',
      username: 'spur',
      inboundPath: '/in',
      tlsMode: 'explicit',
    }) as FtpsInboundSettings;
    expect(await s.adapters.ftpsInbound.test(settings, { password: PASSWORD })).toMatchObject({
      ok: true,
    });
    expect(s.server.calls).toContain('list:/in');
  });
});

describe.each(['ftp', 'ftps'] as const)('%s inbound temporary upload names (WP-415)', (type) => {
  const TEMP = tempName('orders.edi');

  it(`REQ-CH-002 an ${type} poll skips a temporary upload name (AC2)`, async () => {
    const s = setup(type);
    s.server.files.set(`/in/${TEMP}`, { bytes: bytes('T'), modifiedAt: OLD });
    s.server.files.set('/in/orders2.edi', { bytes: bytes('O'), modifiedAt: OLD });
    const result = await s.poll({ minAgeSeconds: 0 });
    expect(s.sink.received.map((r) => r.filename)).toEqual(['orders2.edi']);
    expect(result).toMatchObject({
      received: 1,
      failed: 0,
      skipped: { filtered: 0, remembered: 0, unstable: 0, limit: 0 },
    });
    expect(s.server.calls.filter((c) => c.includes('spur-tmp'))).toEqual([]);
    const done = s.logger.lines.find((l) => l.message === 'channel.poll.done');
    expect(done?.data).toMatchObject({
      received: 1,
      skipped: { filtered: 0, remembered: 0, unstable: 0, limit: 0 },
    });
  });

  it(`REQ-CH-002 an ${type} poll picks up the renamed file under the stability rule (AC3)`, async () => {
    const s = setup(type);
    const young = new Date('2026-06-01T09:59:50Z');
    s.server.files.set(`/in/${TEMP}`, { bytes: bytes('AB'), modifiedAt: young });
    const settings = { minAgeSeconds: 3600 };
    expect(await s.poll(settings)).toMatchObject({ received: 0, skipped: { unstable: 0 } });
    const file = s.server.files.get(`/in/${TEMP}`);
    s.server.files.delete(`/in/${TEMP}`);
    if (file !== undefined) s.server.files.set('/in/orders.edi', file);
    expect(await s.poll(settings)).toMatchObject({ received: 0, skipped: { unstable: 1 } });
    expect(await s.poll(settings)).toMatchObject({ received: 1, skipped: { unstable: 0 } });
    expect(s.sink.received.map((r) => r.filename)).toEqual(['orders.edi']);
  });

  it.each([{ postAction: 'delete' }, { postAction: 'move', moveTo: '/done' }])(
    `REQ-CH-002 an ${type} post-action $postAction leaves the temporary file (AC4)`,
    async (over) => {
      const s = setup(type);
      s.server.files.set(`/in/${TEMP}`, { bytes: bytes('T'), modifiedAt: OLD });
      s.server.files.set('/in/orders2.edi', { bytes: bytes('O'), modifiedAt: OLD });
      expect(await s.poll({ minAgeSeconds: 0, ...over })).toMatchObject({ received: 1, failed: 0 });
      expect([...s.server.files.keys()]).toEqual([
        `/in/${TEMP}`,
        ...(over.moveTo ? ['/done/orders2.edi'] : []),
      ]);
      expect(s.server.calls.filter((c) => c.includes('spur-tmp'))).toEqual([]);
    },
  );

  it(`REQ-CH-002 an ${type} poll still takes names that only resemble a temporary name (AC5)`, async () => {
    const s = setup(type);
    for (const name of ['orders.spur-tmp', '..spur-tmp'])
      s.server.files.set(`/in/${name}`, { bytes: bytes('X'), modifiedAt: OLD });
    expect(await s.poll({ minAgeSeconds: 0 })).toMatchObject({ received: 2 });
    expect(s.sink.received.map((r) => r.filename).sort()).toEqual([
      '..spur-tmp',
      'orders.spur-tmp',
    ]);
  });
});

describe('ftp outbound with a stubbed client (REQ-CH-001, REQ-ENG-006)', () => {
  it('REQ-CH-001 uploads to a temporary name then renames to the final name', async () => {
    const s = setup();
    const receipt = await s.adapters.ftpOutbound.send(
      s.ctx,
      outgoing('INV.edi', bytes('hello')),
      s.outSettings(),
      { password: PASSWORD },
    );
    expect(receipt).toMatchObject({ remoteName: 'INV.edi', remoteId: '/out/INV.edi', bytes: 5 });
    const tmp = `/out/${tempName('INV.edi')}`;
    const writes = s.server.calls.filter((c) => /^(uploadFrom|rename)/.test(c));
    expect(writes).toEqual([`uploadFrom:${tmp}`, `rename:${tmp}->/out/INV.edi`]);
    expect(s.server.files.get('/out/INV.edi')?.bytes).toEqual(bytes('hello'));
  });

  it('REQ-ENG-006 a repeat send with the final name present at the same size is skipped', async () => {
    const s = setup();
    s.server.files.set('/out/INV.edi', { bytes: bytes('HELLO') });
    const receipt = await s.adapters.ftpOutbound.send(
      s.ctx,
      { ...outgoing('INV.edi', bytes('hello')), mayHaveSent: true },
      s.outSettings(),
      { password: PASSWORD },
    );
    expect(receipt).toMatchObject({ alreadyPresent: true, bytes: 0 });
    expect(s.server.files.get('/out/INV.edi')?.bytes).toEqual(bytes('HELLO'));
    expect(s.server.calls.some((c) => c.startsWith('uploadFrom'))).toBe(false);
  });

  it('REQ-ENG-006 without SIZE support the listing decides whether the file is present', async () => {
    const s = setup();
    s.server.sizeSupported = false;
    s.server.files.set('/out/A.edi', { bytes: bytes('12345') });
    const first = await s.adapters.ftpOutbound.send(
      s.ctx,
      { ...outgoing('A.edi', bytes('abcde')), mayHaveSent: true },
      s.outSettings(),
      {
        password: PASSWORD,
      },
    );
    expect(first.alreadyPresent).toBe(true);
    expect(s.server.calls).toContain('list:/out');
    const second = await s.adapters.ftpOutbound.send(
      s.ctx,
      { ...outgoing('B.edi', bytes('abcde')), mayHaveSent: true },
      s.outSettings(),
      {
        password: PASSWORD,
      },
    );
    expect(second.alreadyPresent ?? false).toBe(false);
  });

  it('REQ-CH-001 an existing final name of another size is replaced', async () => {
    const s = setup();
    s.server.files.set('/out/C.edi', { bytes: bytes('1') });
    await s.adapters.ftpOutbound.send(s.ctx, outgoing('C.edi', bytes('abc')), s.outSettings(), {
      password: PASSWORD,
    });
    expect(s.server.files.get('/out/C.edi')?.bytes).toEqual(bytes('abc'));
  });

  it('REQ-CH-001 supportsRename false writes the final name directly', async () => {
    const s = setup('ftps');
    await s.adapters.ftpsOutbound.send(
      s.ctx,
      outgoing('D.edi', bytes('d')),
      s.outSettings({ supportsRename: false }),
      { password: PASSWORD },
    );
    const writes = s.server.calls.filter((c) => /^(uploadFrom|rename)/.test(c));
    expect(writes).toEqual(['uploadFrom:/out/D.edi']);
  });

  it('REQ-CH-005 a refused upload gives CHANNEL_REJECTED and removes the temporary file', async () => {
    const s = setup();
    s.server.failOn('rename', new StubFtpError(553, 'Permission denied'));
    await expect(
      s.adapters.ftpOutbound.send(s.ctx, outgoing('E.edi', bytes('e')), s.outSettings(), {
        password: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'CHANNEL_REJECTED' });
    expect([...s.server.files.keys()]).toEqual([]);
    expect(s.server.closed).toBe(s.server.opened);
  });

  it('REQ-CH-005 an unexpected SIZE failure is mapped, not treated as absent', async () => {
    const s = setup();
    s.server.failOn('size', new Error('Timeout (control socket)'));
    await expect(
      s.adapters.ftpOutbound.send(
        s.ctx,
        { ...outgoing('F.edi', bytes('f')), mayHaveSent: true },
        s.outSettings(),
        {
          password: PASSWORD,
        },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
  });

  it('REQ-CH-005 test lists the outbound folder', async () => {
    const s = setup();
    expect(
      await s.adapters.ftpOutbound.test(s.outSettings(), { password: PASSWORD }),
    ).toMatchObject({
      ok: true,
    });
    expect(s.server.calls).toContain('list:/out');
  });
});
