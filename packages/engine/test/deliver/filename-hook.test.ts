// WP-319: outbound filename hooks at deliver (REQ-CH-001 "or a hook script", CR-030).
import { readdir } from 'node:fs/promises';
import {
  ChannelFailure,
  createLocaldirOutboundAdapter,
  type OutboundChannelAdapter,
  registerLocaldirChannel,
} from '@spur/channels';
import type {
  CompiledChannel,
  CompiledConfig,
  CompiledMappingBundle,
  CompiledRoute,
  ScriptRuntime,
} from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { BACKOFF_MINUTES, createRunFunctions, type EngineDeps } from '../../src/index.ts';
import { createWorld, events, RUN, TENANT, type World } from '../framework/support.ts';
import {
  CHANNEL,
  channel,
  enveloped,
  FILE,
  file,
  hookBundle,
  hookSource,
  partner,
  pump,
  runMinutes,
  sendJob,
  tempFolder,
} from './support.ts';

const OTHER_CHANNEL = '01900000-0000-7000-8000-0000000000c2';
const SELF = '01900000-0000-7000-8000-0000000000a2';
const ROUTE = '01900000-0000-7000-8000-0000000000e1';
const RETRY_RUN = '01900000-0000-7000-8000-0000000000aa';
const TOTAL_MINUTES = BACKOFF_MINUTES.reduce((a, b) => a + b, 0);
const BATCH = '01900000-0000-7000-8000-0000000000b1';

/**
 * A merge batch file opened at 10:00 (an outbound file that stays at `translated`), and its merged
 * output, created three hours later as the batch file's child.
 */
async function mergedFile(world: World): Promise<void> {
  await world.adapters.tracking.createArtifact(TENANT, {
    id: BATCH,
    kind: 'file',
    direction: 'out',
    stage: 'translated',
    runId: RUN,
    editype: 'x12',
    channelId: CHANNEL,
  });
  world.adapters.clock.advanceSeconds(3 * 3600);
  await enveloped(world, {}, BATCH);
}

const route: CompiledRoute = {
  id: ROUTE,
  code: 'R-ORDERS',
  name: 'Orders',
  mode: 'translate',
  settings: {} as CompiledRoute['settings'],
  inbound: [],
  outbound: [],
};

const PARTNERS = [
  partner({ attributes: { acknowledgesOurFiles: true } }),
  partner({ id: SELF, code: 'ACME', name: 'Acme', isSelf: true }),
];

/** A localdir channel writing to a new folder, whose settings name hook `NAME` unless told. */
async function hookChannel(
  over: Partial<CompiledChannel> = {},
  hook: string | null = 'NAME',
): Promise<{ channel: CompiledChannel; folder: string }> {
  const folder = await tempFolder();
  const settings = { folder, ...(hook === null ? {} : { filenameHook: { mapping: hook } }) };
  return { channel: channel({ settings, ...over }), folder };
}

async function hookWorld(
  channels: CompiledChannel[],
  mappingBundles: CompiledMappingBundle[],
  over: Partial<CompiledConfig> = {},
): Promise<World> {
  const world = await createWorld({
    channels,
    partners: PARTNERS,
    routes: [route],
    mappingBundles,
    ...over,
  });
  registerLocaldirChannel(world.deps.channels);
  return world;
}

/** The outbound file of the tests, with what a hook reads. */
const envelopedFile = (world: World, over: Parameters<typeof enveloped>[1] = {}) =>
  enveloped(world, {
    fromPartnerId: SELF,
    routeId: ROUTE,
    businessRef: 'PO-7',
    ...over,
  });

const operatorRetry = async (world: World, runId = RETRY_RUN): Promise<void> => {
  await world.adapters.tracking.transitionStatus(TENANT, FILE, {
    from: 'error',
    to: 'queued',
    runId,
  });
  await sendJob(world);
};

/** The sent deliveries of a resend of FILE, after the queue has run. */
async function resend(world: World, channelId?: string): Promise<void> {
  const runs = createRunFunctions(world.deps);
  const { problems } = await runs.resendFiles(TENANT, [FILE], channelId, 'user-1');
  expect(problems).toEqual([]);
  await pump(world);
}

/** Outbound type `failing` on the localdir adapter, whose sends throw while `down()` says so. */
function failingLocaldir(world: World, down: () => ChannelFailure | undefined): { sends: number } {
  const real = createLocaldirOutboundAdapter();
  const seen = { sends: 0 };
  const adapter: OutboundChannelAdapter<unknown> = {
    ...(real as OutboundChannelAdapter<unknown>),
    type: 'failing',
    async send(ctx, out, settings, secrets) {
      seen.sends += 1;
      const failure = down();
      if (failure !== undefined) throw failure;
      return real.send(ctx, out, settings as Parameters<typeof real.send>[2], secrets);
    },
  };
  world.deps.channels.registerOutbound(adapter);
  return seen;
}

describe('a filename hook names the file', () => {
  it('REQ-CH-001 CR-030 AC1 a filename hook names the file and the artifact', async () => {
    const { channel: out, folder } = await hookChannel();
    const name = await hookBundle(
      'NAME',
      '    return `${ctx.partners.to.code}_${file.controlRef}.x12`;',
    );
    const world = await hookWorld([out], [name]);
    await envelopedFile(world);
    await pump(world);

    expect(await readdir(folder)).toEqual(['BIGBOX_000000017.x12']);
    expect(await file(world)).toMatchObject({
      stage: 'sent',
      status: 'ok',
      filename: 'BIGBOX_000000017.x12',
    });
  });

  it('REQ-CH-001 SPEC-Q-389 AC2 the hook gets the rendered template and its own name wins', async () => {
    const { channel: out, folder } = await hookChannel({
      filenameTemplate: '{messageType}_{artifactId}',
    });
    const name = await hookBundle('NAME', "    return 'H_' + file.templateName;");
    const world = await hookWorld([out], [name]);
    await envelopedFile(world);
    await pump(world);

    expect(await readdir(folder)).toEqual([`H_850_${FILE}`]);
    expect((await file(world)).filename).toBe(`H_850_${FILE}`);
  });

  it('SPEC-Q-385 the hook runs the highest version of the mapping in the snapshot', async () => {
    const { channel: out, folder } = await hookChannel();
    const world = await hookWorld(
      [out],
      [
        await hookBundle('NAME', "    return 'old.x12';", 2),
        await hookBundle('NAME', "    return 'new.x12';", 3),
        await hookBundle('OTHER', "    return 'other.x12';", 9),
      ],
    );
    await envelopedFile(world);
    await pump(world);
    expect(await readdir(folder)).toEqual(['new.x12']);
  });

  it('REQ-SCR-012 SPEC-Q-389 AC7 the hook sees the file, its partners, code lists and state', async () => {
    const { channel: out, folder } = await hookChannel();
    const body = `    return [
      file.editype,
      file.messageType,
      file.artifactId === '${FILE}',
      file.controlRef,
      file.businessRef,
      'filenameHint' in file,
      file.templateName === undefined,
      ctx.route.code,
      ctx.partners.from.code,
      ctx.partners.to.name,
      ctx.partners.to.attributes.acknowledgesOurFiles,
      ctx.envelope.controlRef,
      ctx.envelope.test,
      ctx.envelope.sender === undefined && ctx.envelope.receiver === undefined,
      ctx.codes.lookup('DEPOTS', 'BIGBOX', 'depot'),
      ctx.state.get('names', 'prefix'),
    ].join('.');`;
    const world = await hookWorld([out], [await hookBundle('NAME', body)], {
      codeLists: [
        {
          id: 'cl1',
          code: 'DEPOTS',
          name: 'Depots',
          columns: ['depot'],
          entries: { BIGBOX: { depot: 'D9' } },
        },
      ],
    });
    await world.adapters.tracking.putState(
      TENANT,
      { namespace: 'names', key: 'prefix', value: 'P1' },
      null,
    );
    await envelopedFile(world);
    await pump(world);

    expect(await readdir(folder)).toEqual([
      'x12.850.true.000000017.PO-7.false.true.R-ORDERS.ACME.BigBox.true.000000017.false.true.D9.P1',
    ]);
  });

  it('REQ-CH-001 SPEC-Q-389 AC6 a passthrough file goes out under the hook name, not its own', async () => {
    const { channel: out, folder } = await hookChannel();
    const world = await hookWorld([out], [await hookBundle('NAME', "    return 'hooked.edi';")]);
    await envelopedFile(world, { filename: 'orders.edi' });
    await pump(world);
    expect(await readdir(folder)).toEqual(['hooked.edi']);
    expect((await file(world)).filename).toBe('hooked.edi');
  });
});

describe('the same name on every attempt', () => {
  const NOW_HOOK = "    return 'F_' + ctx.now().replace(/[-:.]/g, '') + '.x12';";

  it('REQ-CH-001 Q-267 REQ-SCR-009 AC3 a backoff retry, an operator retry and a resend keep the name', async () => {
    const { channel: out, folder } = await hookChannel({ type: 'failing' });
    const { channel: other, folder: otherFolder } = await hookChannel({
      id: OTHER_CHANNEL,
      code: 'OTHER',
    });
    const world = await hookWorld([out, other], [await hookBundle('NAME', NOW_HOOK)]);
    let failure: ChannelFailure | undefined = new ChannelFailure('connect');
    const seen = failingLocaldir(world, () => failure);
    await envelopedFile(world);

    // The first send fails; the backoff retry a minute later fails with refused credentials.
    await pump(world);
    failure = new ChannelFailure('auth');
    await runMinutes(world, 2);
    expect(seen.sends).toBe(2);
    expect((await file(world)).status).toBe('error');

    // An operator retry an hour later runs the hook again, with the file's creation time.
    world.adapters.clock.advanceSeconds(3600);
    failure = undefined;
    await operatorRetry(world);
    await pump(world);
    const [name] = await readdir(folder);
    expect(name).toMatch(/^F_20261223T100000000Z\.x12$/);
    expect(await file(world)).toMatchObject({ stage: 'sent', filename: name });
    const retries = (await events(world, FILE)).filter((e) => e.level === 'warn');
    expect(retries.map((e) => (e.data as { filename: string }).filename)).toEqual([name]);

    // A resend a day later.
    world.adapters.clock.advanceSeconds(86_400);
    await resend(world, OTHER_CHANNEL);
    expect(await readdir(otherFolder)).toEqual([name]);
  });

  it('section 8 Resend AC8 a resend to another channel uses that channel hook', async () => {
    const { channel: out, folder } = await hookChannel();
    const { channel: other, folder: otherFolder } = await hookChannel(
      { id: OTHER_CHANNEL, code: 'OTHER' },
      'OTHER_NAME',
    );
    const world = await hookWorld(
      [out, other],
      [
        await hookBundle('NAME', "    return 'first_' + file.controlRef;"),
        await hookBundle('OTHER_NAME', "    return 'second_' + file.businessRef;"),
      ],
    );
    await envelopedFile(world);
    await pump(world);
    expect(await readdir(folder)).toEqual(['first_000000017']);

    await resend(world, OTHER_CHANNEL);
    expect(await readdir(otherFolder)).toEqual(['second_PO-7']);
  });

  it('section 8 Resend AC10 a resend from a hook channel to a plain one does not keep the hook name', async () => {
    const { channel: out, folder } = await hookChannel();
    const { channel: other, folder: otherFolder } = await hookChannel(
      { id: OTHER_CHANNEL, code: 'OTHER' },
      null,
    );
    const world = await hookWorld([out, other], [await hookBundle('NAME', "    return 'h.x12';")]);
    await envelopedFile(world);
    await pump(world);
    expect(await readdir(folder)).toEqual(['h.x12']);
    await resend(world, OTHER_CHANNEL);
    const [delivery] = await readdir(otherFolder);
    expect(delivery).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('a failing hook', () => {
  const failing: Array<[string, string, string]> = [
    ['throws', "    throw new Error('no name for this file');", 'throw new Error'],
    ['returns a/b', "    const unused = 1;\n    return 'a/b';", "return 'a/b'"],
    [
      'calls ctx.state.set',
      "    // biome-ignore lint/suspicious/noExplicitAny: the hook context has no set\n    (ctx as any).state.set('ns', 'k', 'v');\n    return 'x';",
      '(ctx as any)',
    ],
  ];

  it.each(failing)(
    'CR-030 SPEC-Q-390 AC4 a hook that %s ends the file MAPPING_ERROR before any send',
    async (_name, body, marker) => {
      const { channel: out } = await hookChannel({ type: 'failing' });
      const world = await hookWorld([out], [await hookBundle('NAME', body)]);
      const seen = failingLocaldir(world, () => undefined);
      await envelopedFile(world);
      await runMinutes(world, TOTAL_MINUTES + 10);

      const line =
        hookSource(body)
          .split('\n')
          .findIndex((l) => l.includes(marker)) + 1;
      expect(line).toBeGreaterThan(0);
      expect(seen.sends).toBe(0);
      const failed = await file(world);
      expect(failed).toMatchObject({
        stage: 'enveloped',
        status: 'error',
        error: {
          code: 'MAPPING_ERROR',
          details: {
            hookKind: 'outboundFilename',
            mappingId: 'NAME-id',
            versionId: 'NAME-v1',
            line,
          },
        },
      });
      expect(failed.filename).toBeUndefined();
      const log = await events(world, FILE);
      expect(log.filter((e) => e.level === 'warn')).toEqual([]);
      expect(log.map((e) => e.code)).toEqual(['NOT_SENT', 'MAPPING_ERROR']);
      expect(world.adapters.queue.deadLetters('deliver')).toEqual([]);
    },
  );

  it('CR-030 SPEC-Q-390 a retry after the hook is fixed runs the hook again and sends', async () => {
    const { channel: out, folder } = await hookChannel();
    const world = await hookWorld([out], [await hookBundle('NAME', "    throw new Error('x');")]);
    await envelopedFile(world);
    await pump(world);
    expect((await file(world)).error?.code).toBe('MAPPING_ERROR');

    const config = await world.adapters.configSnapshots.current(TENANT);
    await world.adapters.configSnapshots.publish(TENANT, {
      ...config,
      mappingBundles: [await hookBundle('NAME', "    return 'fixed.x12';", 2)],
    });
    await operatorRetry(world);
    await pump(world);
    expect(await readdir(folder)).toEqual(['fixed.x12']);
  });

  it('SPEC-Q-390 ctx.fail ends the file MAPPING_FAILED with the tenant code', async () => {
    const { channel: out } = await hookChannel();
    const body = "    ctx.fail('NO-NAME', 'This file has no name');\n    return 'x';";
    const world = await hookWorld([out], [await hookBundle('NAME', body)]);
    await envelopedFile(world);
    await pump(world);
    expect((await file(world)).error).toMatchObject({
      code: 'MAPPING_FAILED',
      tenantCode: 'NO-NAME',
      details: { hookKind: 'outboundFilename', mappingId: 'NAME-id', versionId: 'NAME-v1' },
    });
  });

  it('REQ-SCR-003 SPEC-Q-390 AC5 a hook over its CPU limit ends the file MAPPING_TIMEOUT', async () => {
    const { channel: out } = await hookChannel({ type: 'failing' });
    const world = await hookWorld(
      [out],
      [await hookBundle('NAME', "    for (;;) {}\n    return 'x';")],
    );
    const seen = failingLocaldir(world, () => undefined);
    const real = world.adapters.scripts;
    const scripts: ScriptRuntime = { open: (limits) => real.open({ ...limits, cpuMillis: 200 }) };
    const deps: EngineDeps = { ...world.deps, adapters: { ...world.adapters, scripts } };
    await envelopedFile(world);
    await pump(world, deps);

    expect(seen.sends).toBe(0);
    expect(await file(world)).toMatchObject({
      status: 'error',
      error: {
        code: 'MAPPING_TIMEOUT',
        details: { hookKind: 'outboundFilename', mappingId: 'NAME-id', versionId: 'NAME-v1' },
      },
    });
  });

  it('SPEC-Q-385 a hook with no bundle in the snapshot ends the file CONFIG_INVALID', async () => {
    const { channel: out } = await hookChannel({}, 'MISSING');
    const world = await hookWorld([out], []);
    await envelopedFile(world);
    await pump(world);
    expect(await file(world)).toMatchObject({
      status: 'error',
      error: {
        code: 'CONFIG_INVALID',
        details: { hookKind: 'outboundFilename', mapping: 'MISSING' },
      },
    });
  });
});

it('REQ-CH-001 AC10 a channel without a hook still names by its template', async () => {
  const { channel: out, folder } = await hookChannel(
    { filenameTemplate: '{partner}_{controlRef}' },
    null,
  );
  const world = await hookWorld([out], []);
  await envelopedFile(world);
  await pump(world);
  expect(await readdir(folder)).toEqual(['BIGBOX_000000017']);
});

describe('the time a name is made with', () => {
  it('REQ-CH-001 Q-267 AC10 a merged file is named with its own time, not its batch file time', async () => {
    const { channel: out, folder } = await hookChannel(
      { filenameTemplate: 'm_{time:HHmmss}.x12' },
      null,
    );
    const world = await hookWorld([out], []);
    await mergedFile(world);
    await pump(world);
    expect(await readdir(folder)).toEqual(['m_130000.x12']);
  });

  it('REQ-CH-001 Q-267 AC3 a merged file hook clock is its own time', async () => {
    const { channel: out, folder } = await hookChannel();
    const world = await hookWorld(
      [out],
      [await hookBundle('NAME', "    return 'h_' + ctx.now().slice(11, 19).replace(/:/g, '');")],
    );
    await mergedFile(world);
    await pump(world);
    expect(await readdir(folder)).toEqual(['h_130000']);
  });

  it('section 8 Resend AC3 a resend of a merged file uses the merged file time', async () => {
    const { channel: out, folder } = await hookChannel(
      { filenameTemplate: 'm_{time:HHmmss}.x12' },
      null,
    );
    const { channel: other, folder: otherFolder } = await hookChannel(
      { id: OTHER_CHANNEL, code: 'OTHER', filenameTemplate: 'r_{time:HHmmss}.x12' },
      null,
    );
    const world = await hookWorld([out, other], []);
    await mergedFile(world);
    await pump(world);
    expect(await readdir(folder)).toEqual(['m_130000.x12']);
    world.adapters.clock.advanceSeconds(3600);
    await resend(world, OTHER_CHANNEL);
    expect(await readdir(otherFolder)).toEqual(['r_130000.x12']);
  });
});
