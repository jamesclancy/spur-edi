import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ChannelFailure,
  type ChannelFailureKind,
  createLocaldirOutboundAdapter,
  LocalAs2Transport,
  registerAs2Channel,
  registerLocaldirChannel,
} from '@spur/channels';
import { SpurError } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  as2ObjectKey,
  BACKOFF_MINUTES,
  createRunFunctions,
  type EngineDeps,
  LEASE_SECONDS,
  withAs2ObjectNames,
} from '../../src/index.ts';
import { crashAfter, events, readObject, TENANT, type World } from '../framework/support.ts';
import {
  BODY,
  deliverWorld,
  enveloped,
  FILE,
  file,
  OUT_KEY,
  partner,
  pump,
  runMinutes,
  scripted,
  sendJob,
  tempFolder,
} from './support.ts';

const TOTAL_MINUTES = BACKOFF_MINUTES.reduce((a, b) => a + b, 0);

const fail = (kind: ChannelFailureKind) => (): void => {
  throw new ChannelFailure(kind);
};

const metric = (world: World, name: string) => world.metrics.filter((m) => name in m);

describe('localdir', () => {
  it('REQ-ENG-050 REQ-CH-001 AC1 writes the rendered name through a temporary one and ends sent', async () => {
    const folder = await tempFolder();
    const template = '{partner}_{messageType}_{controlRef}_{date:YYYYMMDD}.x12';
    const world = await deliverWorld({ settings: { folder }, filenameTemplate: template }, [
      partner({ attributes: {} }),
    ]);
    const renames: string[][] = [];
    registerLocaldirChannel(world.deps.channels, {
      fs: {
        rename: async (from, to) => {
          renames.push([from, to]);
          await rename(from, to);
        },
      },
    });
    await enveloped(world);
    await pump(world);

    const name = 'BIGBOX_850_000000017_20261223.x12';
    expect(await readdir(folder)).toEqual([name]);
    expect(await readFile(join(folder, name), 'utf8')).toBe(BODY);
    expect(renames).toEqual([[join(folder, `.${name}.spur-tmp`), join(folder, name)]]);
    expect(await file(world)).toMatchObject({
      stage: 'sent',
      status: 'ok',
      filename: name,
      ackState: 'none',
    });
    expect(await events(world, FILE)).toMatchObject([
      { level: 'info', code: 'SENT', data: { remoteName: name, bytes: BODY.length } },
    ]);
    expect(metric(world, 'FilesSent')).toMatchObject([{ FilesSent: 1, ChannelType: 'localdir' }]);
  });

  it('REQ-ENG-050 sends only the byte range of the artifact', async () => {
    const folder = await tempFolder();
    const world = await deliverWorld({ settings: { folder } });
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world, { blob: { key: OUT_KEY, offset: 8, length: 6 } });
    await pump(world);
    // Without a template the file is named after the artifact (Q-267).
    expect(await readFile(join(folder, FILE), 'utf8')).toBe(BODY.slice(8, 14));
  });

  it('REQ-ENG-006 NFR-09 AC2 a repeated job skips the upload and completes once', async () => {
    const folder = await tempFolder();
    // The time in the name would differ if the second run rendered it from the clock.
    const world = await deliverWorld({
      settings: { folder },
      filenameTemplate: 'po_{time:HHmmss}_{counter:po}.x12',
    });
    let renames = 0;
    registerLocaldirChannel(world.deps.channels, {
      fs: {
        rename: async (from, to) => {
          renames += 1;
          await rename(from, to);
        },
      },
    });
    await enveloped(world);
    // The first run sends the file and then cannot record it.
    await pump(world, withoutCompleteStage(world));
    expect(renames).toBe(1);
    expect((await file(world)).status).toBe('queued');

    world.adapters.clock.advanceSeconds(60);
    await pump(world);
    await sendJob(world);
    await pump(world);
    expect(renames).toBe(1);
    expect(await readdir(folder)).toEqual(['po_100000_1.x12']);
    expect(await file(world)).toMatchObject({ stage: 'sent', status: 'ok' });
    expect(await events(world, FILE)).toMatchObject([
      { code: 'SENT', data: { alreadyPresent: true } },
    ]);
  });
});

/** The world's deps with a store whose `completeStage` always fails. */
function withoutCompleteStage(world: World): EngineDeps {
  const { tracking } = world.adapters;
  const proxy = new Proxy(tracking, {
    get(target, name) {
      if (name === 'completeStage') return () => Promise.reject(new Error('unavailable'));
      const member: unknown = Reflect.get(target, name);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  return { ...world.deps, adapters: { ...world.adapters, tracking: proxy } };
}

describe('the skip rule', () => {
  const name = 'orders.csv';
  /** Another file of the same name and size, as yesterday's `orders.csv`. */
  const other = 'x'.repeat(BODY.length);

  async function folderWorld() {
    const folder = await tempFolder();
    const path = join(folder, name);
    await writeFile(path, other);
    const world = await deliverWorld({ settings: { folder } });
    return { world, path, read: () => readFile(path, 'utf8') };
  }

  it('REQ-ENG-006 Q-267 AC6 a new file replaces another one of the same name and size', async () => {
    const { world, read } = await folderWorld();
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world, { filename: name });
    await pump(world);
    expect(await read()).toBe(BODY);
    expect(await events(world, FILE)).toMatchObject([
      { code: 'SENT', data: { bytes: BODY.length } },
    ]);
  });

  it('REQ-ENG-006 AC6 a redelivery after a crash between the upload and the flip skips', async () => {
    const { world, path, read } = await folderWorld();
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world, { filename: name });
    await pump(world, crashAfter(world, 'tracking.takeLease', 1).deps);
    // That worker died before it sent anything; the next one dies after its upload.
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await writeFile(path, 'other');
    await pump(world, withoutCompleteStage(world));
    expect(await read()).toBe(BODY);
    await writeFile(path, other);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await pump(world);
    expect(await read()).toBe(other);
    expect(await events(world, FILE)).toMatchObject([
      { code: 'SENT', data: { alreadyPresent: true } },
    ]);
  });

  it.each([
    ['could not connect', true],
    ['had started to upload', false],
  ])('REQ-ENG-006 AC6 a retry after a send that %s: sent again %s', async (_name, sentAgain) => {
    const { world, read } = await folderWorld();
    const real = createLocaldirOutboundAdapter();
    let sends = 0;
    world.deps.channels.registerOutbound({
      ...real,
      async send(ctx, file, settings, secrets) {
        sends += 1;
        if (sends === 1) {
          if (!sentAgain) (await file.open()).destroy();
          throw new ChannelFailure('connect');
        }
        return real.send(ctx, file, settings, secrets);
      },
    });
    await enveloped(world, { filename: name });
    await runMinutes(world, 1);
    expect(sends).toBe(2);
    expect((await file(world)).stage).toBe('sent');
    expect(await read()).toBe(sentAgain ? BODY : other);
  });

  it('REQ-ENG-006 AC6 a later attempt that uploads and crashes is skipped by the next', async () => {
    const { world, path, read } = await folderWorld();
    const real = createLocaldirOutboundAdapter();
    let sends = 0;
    world.deps.channels.registerOutbound({
      ...real,
      async send(...args) {
        sends += 1;
        if (sends === 1) throw new ChannelFailure('connect');
        return real.send(...args);
      },
    });
    await enveloped(world, { filename: name });
    await pump(world);
    world.adapters.clock.advanceSeconds(60);
    await pump(world, withoutCompleteStage(world));
    expect(await read()).toBe(BODY);
    await writeFile(path, other);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await pump(world);
    expect(sends).toBe(3);
    expect(await read()).toBe(other);
  });

  it('REQ-ENG-006 AC6 an operator retry after refused credentials sends the file', async () => {
    const { world, read } = await folderWorld();
    const real = createLocaldirOutboundAdapter();
    let sends = 0;
    world.deps.channels.registerOutbound({
      ...real,
      async send(...args) {
        sends += 1;
        if (sends === 1) throw new ChannelFailure('auth');
        return real.send(...args);
      },
    });
    await enveloped(world, { filename: name });
    await pump(world);
    expect((await file(world)).status).toBe('error');
    await world.adapters.tracking.transitionStatus(TENANT, FILE, {
      from: 'error',
      to: 'queued',
      runId: '01900000-0000-7000-8000-0000000000aa',
    });
    await sendJob(world);
    await pump(world);
    expect((await file(world)).stage).toBe('sent');
    expect(await read()).toBe(BODY);
  });

  it.each([
    ['may have uploaded the file', true, other],
    ['ended before their upload', false, BODY],
  ])(
    'REQ-ENG-006 Q-267 an operator retry after attempts that %s follows the skip rule',
    async (_name, opened, expected) => {
      const { world, read } = await folderWorld();
      const real = createLocaldirOutboundAdapter();
      let down = true;
      world.deps.channels.registerOutbound({
        ...real,
        async send(ctx, file, settings, secrets) {
          if (!down) return real.send(ctx, file, settings, secrets);
          if (opened) (await file.open()).destroy();
          throw new ChannelFailure('connect');
        },
      });
      await enveloped(world, { filename: name });
      await runMinutes(world, TOTAL_MINUTES + 10);
      expect((await file(world)).status).toBe('error');
      down = false;
      const runs = createRunFunctions(world.deps);
      const { problems } = await runs.retryArtifacts(TENANT, [FILE], 'user-1');
      expect(problems).toEqual([]);
      await pump(world);
      expect((await file(world)).stage).toBe('sent');
      expect(await read()).toBe(expected);
    },
  );

  it('REQ-ENG-006 AC6 a retry after a failed read of the bytes sends the file', async () => {
    const { world, read } = await folderWorld();
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world, { filename: name });
    const { blobs } = world.adapters;
    const get = blobs.get.bind(blobs);
    blobs.get = () => Promise.reject(new Error('unavailable'));
    await pump(world);
    expect((await file(world)).status).toBe('queued');
    blobs.get = get;
    world.adapters.clock.advanceSeconds(60);
    await pump(world);
    expect((await file(world)).stage).toBe('sent');
    expect(await read()).toBe(BODY);
  });

  it('REQ-ENG-006 AC6 a retry after a failed load of the config snapshot sends the file', async () => {
    const { world, read } = await folderWorld();
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world, { filename: name });
    const { configSnapshots } = world.adapters;
    const current = configSnapshots.current.bind(configSnapshots);
    configSnapshots.current = () => Promise.reject(new Error('unavailable'));
    await pump(world);
    expect((await file(world)).status).toBe('queued');
    expect(await events(world, FILE)).toMatchObject([
      { code: 'NOT_SENT', data: { uploadStarted: false } },
    ]);
    configSnapshots.current = current;
    world.adapters.clock.advanceSeconds(60);
    await pump(world);
    expect((await file(world)).stage).toBe('sent');
    expect(await read()).toBe(BODY);
  });

  it('REQ-ENG-006 AC6 a failed load of the config snapshot after an upload does not send again', async () => {
    const { world, path, read } = await folderWorld();
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world, { filename: name });
    await pump(world, withoutCompleteStage(world));
    expect(await read()).toBe(BODY);
    await writeFile(path, other);
    const { configSnapshots } = world.adapters;
    const current = configSnapshots.current.bind(configSnapshots);
    configSnapshots.current = () => Promise.reject(new Error('unavailable'));
    world.adapters.clock.advanceSeconds(60);
    await pump(world);
    configSnapshots.current = current;
    world.adapters.clock.advanceSeconds(60);
    await pump(world);
    expect((await file(world)).stage).toBe('sent');
    expect(await read()).toBe(other);
  });
});

describe('names without a template', () => {
  it.each([
    '../orders.csv',
    'in/orders.csv',
    'in\\orders.csv',
    'orders\u0000.csv',
    'a\n.csv',
    '..',
  ])('REQ-CH-001 AC7 the original name %j does not leave the folder', async (filename) => {
    const root = await tempFolder();
    const folder = join(root, 'out');
    await mkdir(folder);
    const world = await deliverWorld({ settings: { folder } });
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world, { filename });
    await pump(world);
    expect(await file(world)).toMatchObject({
      status: 'error',
      error: { code: 'CONFIG_INVALID' },
    });
    expect(await readdir(root, { recursive: true })).toEqual(['out']);
  });
});

describe('backoff', () => {
  it('REQ-ENG-052 AC3 retries after 1, 5, 15, 60 and 240 minutes, then ends in error', async () => {
    const world = await deliverWorld({ type: 'scripted' });
    const sends = scripted(world, fail('connect'));
    await enveloped(world);
    await runMinutes(world, TOTAL_MINUTES - 1);
    expect(sends.minutes).toEqual([0, 1, 6, 21, 81]);
    expect((await file(world)).status).toBe('queued');

    await runMinutes(world, 60);
    expect(sends.minutes).toEqual([0, 1, 6, 21, 81, 321]);
    expect(await file(world)).toMatchObject({
      stage: 'enveloped',
      status: 'error',
      error: { code: 'CHANNEL_UNREACHABLE' },
    });
    const log = await events(world, FILE);
    expect(log.map((e) => e.level)).toEqual([...BACKOFF_MINUTES.map(() => 'warn'), 'error']);
    expect(log.every((e) => e.code === 'CHANNEL_UNREACHABLE')).toBe(true);
    expect(metric(world, 'Errors')).toMatchObject([{ Code: 'CHANNEL_UNREACHABLE' }]);
    expect(world.adapters.queue.deadLetters('deliver')).toEqual([]);
  });

  it('REQ-ENG-052 an operator retry after the final error gets the whole schedule again', async () => {
    const world = await deliverWorld({ type: 'scripted' });
    const sends = scripted(world, fail('connect'));
    await enveloped(world);
    await runMinutes(world, TOTAL_MINUTES + 10);
    expect(sends.names).toHaveLength(6);
    await world.adapters.tracking.transitionStatus(TENANT, FILE, {
      from: 'error',
      to: 'queued',
      runId: '01900000-0000-7000-8000-0000000000aa',
    });
    await sendJob(world);
    await runMinutes(world, 1);
    expect(sends.names).toHaveLength(8);
    expect((await file(world)).status).toBe('queued');
  });

  it('REQ-ENG-052 an operator retry restarts the schedule when the final error event was lost', async () => {
    const world = await deliverWorld({ type: 'scripted' });
    const { tracking } = world.adapters;
    const sends = scripted(world, fail('connect'));
    await enveloped(world);
    const append = tracking.appendEvents.bind(tracking);
    const lost = vi.spyOn(tracking, 'appendEvents').mockImplementation(async (...args) => {
      if (args[2].some((e) => e.level === 'error')) throw new Error('down');
      return append(...args);
    });
    await runMinutes(world, TOTAL_MINUTES + 10);
    lost.mockRestore();
    expect((await file(world)).status).toBe('error');
    expect((await events(world, FILE)).some((e) => e.level === 'error')).toBe(false);

    await createRunFunctions(world.deps).retryArtifacts(TENANT, [FILE], 'user-1');
    await runMinutes(world, 1);
    expect(sends.names).toHaveLength(8);
    expect((await file(world)).status).toBe('queued');
  });

  it('REQ-ENG-003 a job that arrives before the retry is due sends nothing', async () => {
    const world = await deliverWorld({ type: 'scripted' });
    const sends = scripted(world, (attempt) => {
      if (attempt < 3) fail('timeout')();
    });
    await enveloped(world);
    await runMinutes(world, 1);
    await sendJob(world);
    await runMinutes(world, 4);
    expect(sends.minutes).toEqual([0, 1]);
    await runMinutes(world, 1);
    expect(sends.minutes).toEqual([0, 1, 6]);
    expect((await file(world)).stage).toBe('sent');
  });

  it('REQ-ENG-005 the retry job is sent before the lease is released', async () => {
    const world = await deliverWorld({ type: 'scripted' });
    scripted(world, fail('connect'));
    await enveloped(world);
    let statusAtSend: string | undefined;
    const { queue } = world.adapters;
    const send = queue.send.bind(queue);
    queue.send = async (...args) => {
      statusAtSend = (await file(world)).status;
      await send(...args);
    };
    await pump(world);
    expect(statusAtSend).toBe('processing');
    expect((await file(world)).status).toBe('queued');
  });

  it.each([
    ['auth', 'CHANNEL_AUTH'],
    ['rejected', 'CHANNEL_REJECTED'],
  ] as const)(
    'REQ-ENG-007 AC4 %s is not retryable and ends in error at once',
    async (kind, code) => {
      const world = await deliverWorld({ type: 'scripted' });
      const sends = scripted(world, fail(kind));
      await enveloped(world);
      await runMinutes(world, 10);
      expect(sends.names).toHaveLength(1);
      expect(await file(world)).toMatchObject({ status: 'error', error: { code } });
    },
  );

  it('REQ-CH-001 AC6 every retry uses the first counter value', async () => {
    const world = await deliverWorld({
      type: 'scripted',
      filenameTemplate: '{counter:po}_{time:HHmmss}.x12',
    });
    const sends = scripted(world, (attempt) => {
      if (attempt < 3) fail('reset')();
    });
    await enveloped(world);
    await runMinutes(world, 6);
    expect(sends.names).toEqual(Array(3).fill('1_100000.x12'));
    expect(await world.adapters.tracking.getCounter(TENANT, 'po')).toBe(1n);
    expect((await file(world)).filename).toBe('1_100000.x12');
  });
});

describe('acknowledgement', () => {
  const sentAt = Date.parse('2026-12-23T10:00:00.000Z');
  const due = (minutes: number): string => new Date(sentAt + minutes * 60_000).toISOString();
  const always = { kind: 'x12-997' as const, when: 'always' as const };

  it.each([
    ['the X12 file', { editype: 'x12' as const, messageType: '850' }],
    ['the EDIFACT file', { editype: 'edifact' as const, messageType: 'ORDERS' }],
  ])('REQ-ACK-004 CR-032 a partner that acknowledges our files expects %s', async (_n, over) => {
    const attributes = { acknowledgesOurFiles: true };
    const world = await deliverWorld({ type: 'scripted' }, [partner({ attributes })]);
    scripted(world, () => undefined);
    await enveloped(world, over);
    await pump(world);
    expect(await file(world)).toMatchObject({ ackState: 'expected', ackDueAt: due(120) });
  });

  it('REQ-ACK-004 CR-032 the due time uses the snapshot deadline', async () => {
    const attributes = { acknowledgesOurFiles: true };
    const world = await deliverWorld({ type: 'scripted' }, [
      partner({ attributes, ackSlaMinutes: 45 }),
    ]);
    scripted(world, () => undefined);
    await enveloped(world);
    await pump(world);
    expect(await file(world)).toMatchObject({ ackState: 'expected', ackDueAt: due(45) });
  });

  it.each([
    ['a partner without the setting', {}, {}],
    ['a partner with only acknowledgement always', { acknowledgement: always }, {}],
    [
      'a partner with the setting off',
      { acknowledgesOurFiles: false, acknowledgement: always },
      {},
    ],
    ['a CSV file', { acknowledgesOurFiles: true }, { editype: 'csv' as const, messageType: 'po' }],
    ['a 997', { acknowledgesOurFiles: true }, { messageType: '997' }],
    ['a 999', { acknowledgesOurFiles: true }, { messageType: '999' }],
    ['a TA1', { acknowledgesOurFiles: true }, { messageType: 'TA1' }],
    [
      'a CONTRL',
      { acknowledgesOurFiles: true },
      { editype: 'edifact' as const, messageType: 'CONTRL' },
    ],
  ])('REQ-ACK-002 REQ-ACK-004 CR-032 nothing is expected for %s', async (_n, attributes, over) => {
    const world = await deliverWorld({ type: 'scripted' }, [partner({ attributes })]);
    scripted(world, () => undefined);
    await enveloped(world, over);
    await pump(world);
    const sent = await file(world);
    expect(sent).toMatchObject({ stage: 'sent', ackState: 'none' });
    expect(sent.ackDueAt).toBeUndefined();
  });
});

it('REQ-CH-010 Q-134 AC7 an AS2 send transfers a copy that ends in the rendered name', async () => {
  const connectorId = 'c-0123456789abcdef0';
  const world = await deliverWorld({
    type: 'as2',
    settings: {
      connectorId,
      localProfileId: 'p-0123456789abcdef0',
      partnerProfileId: 'p-0123456789abcdef1',
    },
    filenameTemplate: 'po_{controlRef}.x12',
  });
  const { blobs, clock, tracking } = world.adapters;
  const stub = new LocalAs2Transport({
    stubRoot: await tempFolder(),
    blobs,
    clock,
    logger: world.deps.log,
  });
  registerAs2Channel(world.deps.channels, {
    transport: withAs2ObjectNames(stub),
    tracking,
    inbox: {
      list: async () => [],
      afterStore: async () => undefined,
      check: async () => undefined,
    },
  });
  await enveloped(world, { blob: { key: OUT_KEY, offset: 0, length: 8 } });
  await pump(world);

  expect(await file(world)).toMatchObject({ stage: 'sent', status: 'ok' });
  const key = as2ObjectKey(OUT_KEY, 'po_000000017.x12');
  expect(key.endsWith('/po_000000017.x12')).toBe(true);
  expect(await readObject(world, key)).toBe(BODY.slice(0, 8));
  const [transfer = ''] = await readdir(stub.outboxOf(connectorId));
  const manifest = await readFile(
    join(stub.outboxOf(connectorId), transfer, 'manifest.json'),
    'utf8',
  );
  expect(JSON.parse(manifest)).toMatchObject({ objectKey: key, artifactId: FILE, size: 8 });

  // A resend has the same object and name, so it finds the copy in place.
  const { problems } = await createRunFunctions(world.deps).resendFiles(
    TENANT,
    [FILE],
    undefined,
    'user-1',
  );
  expect(problems).toEqual([]);
  await pump(world);
  const [link] = (await tracking.listChildren(TENANT, FILE)).items;
  expect(await tracking.getArtifact(TENANT, link?.childId ?? '')).toMatchObject({
    stage: 'sent',
    status: 'ok',
  });
  expect(await readdir(stub.outboxOf(connectorId))).toHaveLength(2);
});

it('REQ-CH-004 AC8 secrets reach the adapter and nothing else', async () => {
  const world = await deliverWorld({ type: 'scripted', secretRef: 'channel/out' });
  await world.adapters.secrets.put('channel/out', { password: 'hunter2-value' });
  const used: (string | undefined)[] = [];
  scripted(world, (attempt, { password }) => {
    used.push(password);
    // A library error that quotes the credential.
    const text = `login failed with ${password}`;
    if (attempt === 1) throw Object.assign(new Error(text), { code: 'ECONNRESET' });
    throw new ChannelFailure('auth', text);
  });
  await enveloped(world);
  await runMinutes(world, 2);
  expect(used).toEqual(['hunter2-value', 'hunter2-value']);
  const stored = JSON.stringify([
    await file(world),
    await events(world, FILE),
    world.lines,
    world.metrics,
  ]);
  expect(stored).toContain('CHANNEL_AUTH');
  expect(stored).not.toContain('hunter2');
});

it('REQ-ENG-050 a file without an active outbound channel ends in CONFIG_INVALID', async () => {
  const world = await deliverWorld({ direction: 'in' });
  await enveloped(world);
  await pump(world);
  expect(await file(world)).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
});

it('REQ-ENG-050 a file without a stored object ends in NOT_FOUND', async () => {
  const world = await deliverWorld({ type: 'scripted' });
  const sends = scripted(world, () => {
    throw new SpurError('INTERNAL', 'not reached');
  });
  await enveloped(world, { blob: undefined } as never);
  await pump(world);
  expect(sends.names).toEqual([]);
  expect(await file(world)).toMatchObject({ status: 'error', error: { code: 'NOT_FOUND' } });
});
