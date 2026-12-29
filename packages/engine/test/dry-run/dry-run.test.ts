import { createMemoryTrackingStore, MemoryBlobStore } from '@spur/adapters-local';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { DRY_RUN_PREVIEW_BYTES, type DryRunDeps, dryRunRoute, previewOf } from '../../src/index.ts';
import { hookBundle, channel as outChannel } from '../deliver/support.ts';
import {
  EDIFACT_SETTINGS,
  EU_CHANNEL,
  edifactOrder,
  euLegs,
  filterBundle,
  ONLY_EU,
  OUT_CHANNEL,
  outLeg,
  profile,
} from '../envelope/support.ts';
import { TENANT, type World } from '../framework/support.ts';
import {
  ALL_GRAMMARS,
  BUYER,
  CHANNEL,
  grammarRow,
  interchange,
  ordersMessage,
  ROUTE,
} from '../parse/support.ts';
import {
  bundle,
  mappingSource,
  publish,
  ruleFor,
  stubRuntime,
  translateWorld,
} from '../translate/support.ts';

const IN_CHANNEL: CompiledChannel = outChannel({ id: CHANNEL, code: 'IN', direction: 'in' });
const OUT: CompiledChannel = outChannel({ id: OUT_CHANNEL, code: 'OUT' });

/** The counter and state reads of a mapping, in its output (Q-291). */
const COUNTING = `const n = ctx.counters.next('invoice');
    const seen = ctx.state.get('orders', po);
    ctx.state.set('orders', po, 'seen');
    return order(po + '-' + n + '-' + (seen ?? 'new'));`;

/** A world with one route: the ORDERS inbound leg, one rule and one outbound leg. */
async function routeWorld(
  body = COUNTING,
  over: Partial<CompiledConfig> & { outbound?: CompiledConfig['routes'][number]['outbound'] } = {},
): Promise<World> {
  const mapping = await bundle(mappingSource(body));
  const world = await translateWorld(mapping, {
    grammars: ALL_GRAMMARS.map((g) => grammarRow(g)),
  });
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  const { outbound = [outLeg()], ...rest } = over;
  await publish(world, {
    channels: [IN_CHANNEL, OUT],
    routes: routes.map((r) => ({ ...r, outbound })),
    translationRules: [ruleFor(mapping)],
    ...rest,
  });
  return world;
}

/** The world's adapters as the "real" ones, each call recorded; the dry run gets fresh scratch. */
function spied(world: World): { deps: DryRunDeps; calls: string[] } {
  const calls: string[] = [];
  const wrap = <T extends object>(port: string, target: T): T =>
    new Proxy(target, {
      get(object, name) {
        const member: unknown = Reflect.get(object, name);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          calls.push(`${port}.${String(name)}`);
          return member.apply(object, args);
        };
      },
    });
  const { clock, configSnapshots, secrets, scripts } = world.adapters;
  return {
    calls,
    deps: {
      snapshots: wrap('configSnapshots', configSnapshots),
      scratch: {
        clock,
        secrets,
        scripts,
        blobs: new MemoryBlobStore({ clock }),
        tracking: createMemoryTrackingStore({ clock }),
      },
      channels: world.deps.channels,
    },
  };
}

const sample = (messages = 1) =>
  Buffer.from(
    interchange(Array.from({ length: messages }, (_, i) => ordersMessage(String(i + 1)))),
  );

const run = (world: World, bytes: Uint8Array = sample(), routeId = ROUTE) =>
  dryRunRoute(spied(world).deps, { tenantId: TENANT, routeId, bytes, filename: 'orders.edi' });

describe('dryRunRoute', () => {
  it('WP-504 AC10 WP-504c AC1 an ORDERS sample gives one output per outbound file with a preview', async () => {
    const world = await routeWorld();
    const result = await run(world, sample(2));
    expect(result).toMatchObject({ ok: true, documents: 2, issues: [], error: null });
    expect(result.outputs).toHaveLength(2);
    for (const output of result.outputs) {
      expect(output).toMatchObject({
        editype: 'json',
        messageType: 'acme_order_v1',
        toPartnerId: BUYER,
        channelId: OUT_CHANNEL,
      });
      expect(output.filename).toMatch(/^[0-9a-f-]{36}$/);
      expect(output.preview).toContain('"orderNumber"');
    }
    expect(result.outputs.map((o) => o.preview)).toEqual([
      expect.stringContaining('PO-1-1-new'),
      expect.stringContaining('PO-2-2-new'),
    ]);
  });

  it('WP-504c AC1 a channel filename template renders the name the deliver stage would give', async () => {
    const world = await routeWorld();
    const { channels } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      channels: channels.map((c) =>
        c.id === OUT_CHANNEL ? { ...c, filenameTemplate: '{partner}_{messageType}.json' } : c,
      ),
    });
    const { outputs } = await run(world);
    expect(outputs.map((o) => o.filename)).toEqual(['BUYER_acme_order_v1.json']);
  });

  it.each([
    [
      'names the output',
      "    return ctx.partners.to.code + '_' + file.messageType + '.json';",
      'BUYER_acme_order_v1.json',
    ],
    ['fails: the output has no name', "    throw new Error('no name');", null],
  ])(
    'WP-504c WP-319 AC9 a channel filename hook %s as the deliver stage would',
    async (_name, body, expected) => {
      const world = await routeWorld();
      const { channels, mappingBundles } = await world.adapters.configSnapshots.current(TENANT);
      const settings = { ...OUT.settings, filenameHook: { mapping: 'NAME' } };
      await publish(world, {
        channels: channels.map((c) => (c.id === OUT_CHANNEL ? { ...c, settings } : c)),
        mappingBundles: [...mappingBundles, await hookBundle('NAME', body)],
      });
      const { ok, outputs } = await run(world);
      expect(ok).toBe(true);
      expect(outputs.map((o) => o.filename)).toEqual([expected]);
    },
  );

  it('WP-504 AC10 WP-504c AC2 dryRunRoute writes nothing to the real stores and moves no counter', async () => {
    const world = await routeWorld();
    const { tracking, queue } = world.adapters;
    await tracking.resetCounter(TENANT, 'invoice', 41n);
    await tracking.putState(TENANT, { namespace: 'orders', key: 'PO-1', value: 'old' }, null);
    const { deps, calls } = spied(world);
    const result = await dryRunRoute(deps, { tenantId: TENANT, routeId: ROUTE, bytes: sample() });
    expect(result.ok).toBe(true);
    // Q-291: counters and state start empty; the real ones are neither read nor moved.
    expect(result.outputs[0]?.preview).toContain('PO-1-1-new');
    expect(result.controlNumbers).toBe('placeholder');
    expect(calls).toEqual(['configSnapshots.current']);
    expect(await tracking.getCounter(TENANT, 'invoice')).toBe(41n);
    const none = async () => [];
    const queued = await queue.pump({
      ingest: none,
      process: none,
      flush: none,
      webhook: none,
      deliver: none,
      large: none,
    });
    expect(queued).toBe(0);
    expect((await tracking.getState(TENANT, 'orders', 'PO-1'))?.value).toBe('old');
    expect((await tracking.listRuns(TENANT, {})).items).toEqual([]);
  });

  it('WP-504c AC2 envelope control numbers come from empty scratch counters', async () => {
    const world = await routeWorld('return order(po);', {
      envelopeProfiles: [profile('p-edifact', EDIFACT_SETTINGS)],
    });
    const { runtime } = stubRuntime(() => ({ outputs: [edifactOrder()] }));
    world.adapters.scripts = runtime;
    await world.adapters.tracking.resetCounter(TENANT, `ctl:edifact:unb:${BUYER}`, 500n);
    const counters = () => world.adapters.tracking.listCounters(TENANT, 'ctl:');
    const before = await counters();
    const { outputs, ok } = await run(world);
    expect(ok).toBe(true);
    expect(outputs).toMatchObject([{ editype: 'edifact', messageType: 'ORDERS_D96A' }]);
    expect(outputs[0]?.preview).toMatch(/^UNB\+UNOC:3\+SPUR:ZZ\+DEMOBUYER:ZZ\+\d{6}:\d{4}\+1'/);
    expect(await counters()).toEqual(before);
    expect(before.items).toHaveLength(1);
  });

  it('WP-504c AC3 a sample with a syntax error returns ok false with its issues and the parse error', async () => {
    const world = await routeWorld();
    const broken = Buffer.from(
      interchange([ordersMessage('1').replace("BGM+220+PO-1+9'", "BGM+220+PO-1+9+X+Y+Z+Q'")]),
    );
    const result = await run(world, broken);
    expect(result.ok).toBe(false);
    expect(result.outputs).toEqual([]);
    expect(result.issues.length).toBeGreaterThan(0);
    // Four extra data elements on BGM break the segment's structure.
    expect(result.issues[0]).toMatchObject({ severity: 'error', code: 'PARSE_STRUCTURE' });
    expect(result.error?.code).toBe('PARSE_STRUCTURE');
  });

  it('WP-504c AC3 a file that is not EDI at all returns ok false with an error, not a throw', async () => {
    const world = await routeWorld();
    const result = await run(world, Buffer.from('hello'));
    expect(result.ok).toBe(false);
    expect(result.error).not.toBeNull();
  });

  it('WP-504c AC3 a document with no translation rule returns ok false with NO_TRANSLATION', async () => {
    const world = await routeWorld();
    await publish(world, { translationRules: [] });
    const result = await run(world);
    expect(result).toMatchObject({ ok: false, documents: 1, outputs: [] });
    expect(result.error?.code).toBe('NO_TRANSLATION');
  });

  it('WP-504c an unknown route throws NOT_FOUND on the routeId field', async () => {
    const world = await routeWorld();
    await expect(
      run(world, sample(), '01900000-0000-7000-8000-0000000000ff'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { field: 'routeId' } });
  });

  it('WP-504c a merging leg is shown as one unmerged output per document', async () => {
    const world = await routeWorld(COUNTING, {
      outbound: [outLeg({ mergePolicy: { kind: 'per-run' } as never })],
    });
    const result = await run(world, sample(2));
    expect(result.ok).toBe(true);
    expect(result.outputs).toHaveLength(2);
  });

  it('WP-320 AC8 WP-504c dryRunRoute reports the leg a route filter hook picks', async () => {
    const world = await routeWorld(COUNTING, {
      outbound: euLegs(),
      envelopeProfiles: [profile('p-edifact', EDIFACT_SETTINGS)],
    });
    const { channels, routes, mappingBundles } =
      await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      channels: [...channels, outChannel({ id: EU_CHANNEL, code: 'EU' })],
      mappingBundles: [...mappingBundles, await filterBundle('ONLY_EU', ONLY_EU)],
      routes: routes.map((r) => ({
        ...r,
        mode: 'passthrough',
        settings: { outboundLegFilters: [{ seq: 1, hook: { mapping: 'ONLY_EU' } }] },
      })),
    });
    const eu = ordersMessage('1').replace('+PO-1+', '+EU-1+');
    const result = await run(world, Buffer.from(interchange([eu, ordersMessage('2')])));
    expect(result).toMatchObject({ ok: true, documents: 2, error: null });
    const byRef = Object.fromEntries(
      result.outputs.map((o) => [/BGM\+220\+([^+']+)/.exec(o.preview ?? '')?.[1], o.channelId]),
    );
    expect(byRef).toEqual({ 'EU-1': EU_CHANNEL, 'PO-2': OUT_CHANNEL });
  });

  it('WP-504c AC6 two dry runs of one sample return the same result', async () => {
    const world = await routeWorld();
    const first = await run(world, sample(2));
    const second = await run(world, sample(2));
    expect(second).toEqual(first);
  });

  it('REQ-CH-012 WP-539 AC9 a dry run writes no archive copy, inbound or outbound', async () => {
    const world = await routeWorld('return order(po);', {
      channels: [
        { ...IN_CHANNEL, archive: true },
        { ...OUT, archive: true },
      ],
    });
    const { deps } = spied(world);
    const keys: string[] = [];
    const { blobs } = deps.scratch;
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, body, meta) => {
      keys.push(key);
      return put(key, body, meta);
    };
    const result = await dryRunRoute(deps, { tenantId: TENANT, routeId: ROUTE, bytes: sample() });
    expect(result.ok).toBe(true);
    expect(result.outputs).toHaveLength(1);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((k) => k.includes('/archive/'))).toEqual([]);
  });
});

describe('previewOf', () => {
  it('WP-504c a preview is cut to 64 KB and is null for a binary output', () => {
    expect(previewOf(Buffer.from('UNA:+.? '))).toBe('UNA:+.? ');
    const long = Buffer.from('é'.repeat(DRY_RUN_PREVIEW_BYTES));
    const cut = previewOf(long) ?? '';
    expect(Buffer.byteLength(cut)).toBe(DRY_RUN_PREVIEW_BYTES);
    expect(cut.endsWith('é')).toBe(true);
    expect(previewOf(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]))).toBeNull();
    // ISO 8859-1 text (EDIFACT UNOC) is not UTF-8, and still text.
    expect(previewOf(Buffer.from([0x42, 0x47, 0x4d, 0xe9]))).toBe('BGMé');
  });
});
