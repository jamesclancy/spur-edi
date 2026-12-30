import { createMemoryTrackingStore, MemoryBlobStore } from '@spur/adapters-local';
import { grammarSource, loadGrammar } from '@spur/grammar';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  checkSample,
  type DryRunDeps,
  dryRunRoute,
  SYNC_MAX_OUTPUTS,
  syncTranslate,
  syncValidate,
} from '../../src/index.ts';
import { channel as outChannel } from '../deliver/support.ts';
import { OUT_CHANNEL, outLeg } from '../envelope/support.ts';
import { TENANT, type World } from '../framework/support.ts';
import { CHANNEL, interchange, ORDERS, ordersMessage, ROUTE } from '../parse/support.ts';
import {
  bundle,
  mappingSource,
  publish,
  ruleFor,
  sampleSource,
  translateWorld,
} from '../translate/support.ts';

// WP-821: the engine side of `POST /sync/{tenant}/validate` and `/translate` (REQ-API-015, Q-963).

const IN_CHANNEL: CompiledChannel = outChannel({ id: CHANNEL, code: 'IN', direction: 'in' });
const OUT: CompiledChannel = outChannel({ id: OUT_CHANNEL, code: 'OUT' });

/** The section 10 example route: ORDERS D96A in, the example mapping, JSON out. */
async function exampleWorld(source = sampleSource('edifact-orders-to-json')): Promise<World> {
  const mapping = await bundle(source);
  const world = await translateWorld(mapping);
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    channels: [IN_CHANNEL, OUT],
    routes: routes.map((r) => ({ ...r, outbound: [outLeg()] })),
    translationRules: [ruleFor(mapping)],
  });
  return world;
}

function scratchDeps(world: World): DryRunDeps & { calls: string[] } {
  const calls: string[] = [];
  const { clock, configSnapshots, secrets, scripts } = world.adapters;
  return {
    calls,
    snapshots: {
      current: (tenantId) => {
        calls.push('configSnapshots.current');
        return configSnapshots.current(tenantId);
      },
    },
    scratch: {
      clock,
      secrets,
      scripts,
      blobs: new MemoryBlobStore({ clock }),
      tracking: createMemoryTrackingStore({ clock }),
    },
    channels: world.deps.channels,
  };
}

const sample = (messages = 1) =>
  Buffer.from(
    interchange(Array.from({ length: messages }, (_, i) => ordersMessage(String(i + 1)))),
  );
const broken = () =>
  Buffer.from(
    interchange([ordersMessage('1').replace("BGM+220+PO-1+9'", "BGM+220+PO-1+9+X+Y+Z+Q'")]),
  );

const translate = (world: World, bytes: Uint8Array, over: { channelCode?: string } = {}) =>
  syncTranslate(scratchDeps(world), {
    tenantId: TENANT,
    routeCode: 'R',
    bytes,
    maxOutputs: SYNC_MAX_OUTPUTS,
    ...over,
  });

describe('syncValidate', () => {
  it('REQ-API-015 WP-821 AC1 a valid D96A ORDERS is ok with no issues', async () => {
    const world = await exampleWorld();
    const result = await syncValidate(world.adapters.configSnapshots, {
      tenantId: TENANT,
      messageType: ORDERS.messageType,
      bytes: sample(2),
    });
    expect(result).toEqual({ ok: true, documents: 2, issues: [] });
  });

  it('REQ-API-015 WP-821 AC1 a broken ORDERS reports the issues checkSample reports', async () => {
    const world = await exampleWorld();
    const config = await world.adapters.configSnapshots.current(TENANT);
    const result = await syncValidate(world.adapters.configSnapshots, {
      tenantId: TENANT,
      messageType: ORDERS.messageType,
      version: ORDERS.version,
      bytes: broken(),
    });
    const grammar = loadGrammar(
      `edifact/${ORDERS.messageType}@${ORDERS.version}`,
      grammarSource([ORDERS]),
    ).compiled;
    const expected = checkSample(grammar, config.codeLists, broken());
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues).toEqual(expected.issues);
    expect(result.issues[0]).toMatchObject({ code: 'PARSE_STRUCTURE', severity: 'error' });
  });

  it('REQ-API-015 WP-821 AC1 an empty body is not valid: it holds no document', async () => {
    const world = await exampleWorld();
    const result = await syncValidate(world.adapters.configSnapshots, {
      tenantId: TENANT,
      messageType: ORDERS.messageType,
      bytes: new Uint8Array(),
    });
    expect(result).toMatchObject({ ok: false, documents: 0, issues: [{ code: 'NO_DOCUMENT' }] });
  });

  it.each([
    ['an unknown message type', 'NOPE', undefined],
    ['an unknown version', ORDERS.messageType, 999],
  ])('WP-821 AC7 %s throws NOT_FOUND on the grammar field', async (_name, messageType, version) => {
    const world = await exampleWorld();
    await expect(
      syncValidate(world.adapters.configSnapshots, {
        tenantId: TENANT,
        messageType,
        ...(version === undefined ? {} : { version }),
        bytes: sample(),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { field: 'grammar' } });
  });

  it('WP-821 AC7 a message type of two editypes is ambiguous: FIELD_INVALID on grammar', async () => {
    const world = await exampleWorld();
    const config = await world.adapters.configSnapshots.current(TENANT);
    const orders = config.grammars.find((g) => g.messageType === ORDERS.messageType);
    const twin = { ...orders, id: 'twin', editype: 'x12' } as CompiledConfig['grammars'][number];
    await publish(world, { grammars: [...config.grammars, twin] });
    await expect(
      syncValidate(world.adapters.configSnapshots, {
        tenantId: TENANT,
        messageType: ORDERS.messageType,
        bytes: sample(),
      }),
    ).rejects.toMatchObject({ code: 'FIELD_INVALID', details: { field: 'grammar' } });
  });
});

describe('syncTranslate', () => {
  it('REQ-API-015 WP-821 AC2 the section 10 route gives the dry run output, whole, and writes nothing real', async () => {
    const world = await exampleWorld();
    const { tracking } = world.adapters;
    await tracking.resetCounter(TENANT, 'invoice', 41n);
    const deps = scratchDeps(world);
    const result = await syncTranslate(deps, {
      tenantId: TENANT,
      routeCode: 'R',
      bytes: sample(),
      maxOutputs: SYNC_MAX_OUTPUTS,
    });
    const dry = await dryRunRoute(scratchDeps(world), {
      tenantId: TENANT,
      routeId: ROUTE,
      bytes: sample(),
    });
    expect(result).toMatchObject({ ok: true, documents: 1, issues: [], outputCount: 1 });
    expect(result.outputs).toEqual([
      {
        editype: 'json',
        messageType: dry.outputs[0]?.messageType,
        contentType: 'application/json',
        encoding: 'utf8',
        body: dry.outputs[0]?.preview,
      },
    ]);
    expect(JSON.parse(result.outputs[0]?.body ?? '')).toMatchObject({
      header: { orderNumber: 'PO-1' },
    });
    // Only the snapshot is read; nothing reaches the real stores (Q-291, Q-963).
    expect(deps.calls).toEqual(['configSnapshots.current']);
    expect((await tracking.listRuns(TENANT, {})).items).toEqual([]);
    expect(await tracking.getCounter(TENANT, 'invoice')).toBe(41n);
  });

  it('WP-821 AC2 an output longer than the dry run preview is returned whole', async () => {
    const pad = 'x'.repeat(70 * 1024);
    const world = await exampleWorld(
      mappingSource(`const out = ctx.newDoc();
    out.set('header', { orderNumber: po, orderDate: '2026-12-21', note: '${pad}' });
    return out;`),
    );
    const result = await translate(world, sample());
    expect(result.ok).toBe(true);
    expect(result.outputs[0]?.body.length).toBeGreaterThan(70 * 1024);
    expect(JSON.parse(result.outputs[0]?.body ?? '').header.note).toBe(pad);
  });

  it('WP-821 a channel code picks the inbound leg; an unknown one throws NOT_FOUND on channel', async () => {
    const world = await exampleWorld();
    expect((await translate(world, sample(), { channelCode: 'IN' })).ok).toBe(true);
    await expect(translate(world, sample(), { channelCode: 'NOPE' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      details: { field: 'channel' },
    });
  });

  it('WP-821 AC7 an unknown route throws NOT_FOUND on the route field', async () => {
    const world = await exampleWorld();
    await expect(
      syncTranslate(scratchDeps(world), {
        tenantId: TENANT,
        routeCode: 'NOPE',
        bytes: sample(),
        maxOutputs: SYNC_MAX_OUTPUTS,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { field: 'route' } });
  });

  it('WP-821 AC7 more outputs than the limit returns the count and no bodies', async () => {
    const world = await exampleWorld();
    const result = await translate(world, sample(SYNC_MAX_OUTPUTS + 1));
    expect(result).toMatchObject({ outputCount: SYNC_MAX_OUTPUTS + 1, outputs: [] });
  });

  it('WP-821 outputs over the byte limit are counted and not returned', async () => {
    const world = await exampleWorld();
    const result = await syncTranslate(scratchDeps(world), {
      tenantId: TENANT,
      routeCode: 'R',
      bytes: sample(2),
      maxOutputs: SYNC_MAX_OUTPUTS,
      maxOutputBytes: 10,
    });
    expect(result).toMatchObject({ ok: true, outputCount: 2, outputs: [] });
    expect(result.outputBytes).toBeGreaterThan(10);
  });

  it('WP-821 a route without an inbound channel returns its CONFIG_INVALID as the issue', async () => {
    const world = await exampleWorld();
    await publish(world, { channels: [OUT] });
    const result = await translate(world, sample());
    expect(result).toMatchObject({ ok: false, documents: 0, outputs: [] });
    expect(result.issues).toEqual([expect.objectContaining({ code: 'CONFIG_INVALID' })]);
  });

  it('WP-821 a broken sample returns ok false with its parse issues', async () => {
    const world = await exampleWorld();
    const result = await translate(world, broken());
    expect(result.ok).toBe(false);
    expect(result.outputs).toEqual([]);
    expect(result.issues[0]).toMatchObject({ code: 'PARSE_STRUCTURE' });
  });

  it('WP-821 a failure without detailed issues is reported as one issue with its code', async () => {
    const world = await exampleWorld();
    await publish(world, { translationRules: [] });
    const result = await translate(world, sample());
    expect(result).toMatchObject({ ok: false, outputs: [] });
    expect(result.issues).toEqual([expect.objectContaining({ code: 'NO_TRANSLATION' })]);
  });

  it('WP-821 AC3 an aborted call stops between jobs', async () => {
    const world = await exampleWorld();
    const controller = new AbortController();
    controller.abort();
    const result = await syncTranslate(scratchDeps(world), {
      tenantId: TENANT,
      routeCode: 'R',
      bytes: sample(3),
      maxOutputs: SYNC_MAX_OUTPUTS,
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false, outputs: [] });
    expect(result.issues).toEqual([expect.objectContaining({ code: 'MAPPING_TIMEOUT' })]);
  });

  it('REQ-SCR-003 WP-821 AC3 a mapping that loops ends with the mapping timeout issue', async () => {
    // The sandbox's CPU limit ends the mapping; its wall-clock backstop is twice that on a loaded
    // machine, so the 10-second answer is the API's own race (apps/api/test/sync.test.ts).
    const world = await exampleWorld(mappingSource('for (;;) {}'));
    const result = await translate(world, sample());
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([expect.objectContaining({ code: 'MAPPING_TIMEOUT' })]);
  }, 30_000);
});
