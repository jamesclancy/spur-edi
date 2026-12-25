// WP-320: route filter hooks on outbound legs (CR-030 decision 1, SPEC-Q-386, SPEC-Q-390).
import type { Node } from '@spur/edi-core';
import type { ScriptOutputDocument, ScriptRuntime } from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { describe, expect, it } from 'vitest';
import { LEASE_SECONDS } from '../../src/index.ts';
import { ACK_LEG, acknowledge, ackWorld, demoSet, x12File } from '../acks/support.ts';
import { crashAfter, sweepExpiredLeases, TENANT, type World } from '../framework/support.ts';
import { BUYER, documentsOf, receive, SUPPLIER } from '../parse/support.ts';
import { publish, withScripts } from '../translate/support.ts';
import {
  EU_CHANNEL,
  edifactTree,
  euLegs,
  filterBundle,
  ONLY_EU,
  OUT_CHANNEL,
  ordersFile,
  outboundWorld,
  outLeg,
  processJob,
  readOutbound,
  send,
} from './support.ts';

const GROUP = '01900000-0000-7000-8000-0000000000d9';

/** The day the test clock receives files on, as `ctx.now()` reads it in a hook. */
const RECEIVED_DAY = '2026-12-23';

const ALWAYS = 'return true;';
const NEVER = 'return false;';

/** An EDIFACT ORDERS output whose BGM 1004 is `ref`. */
const order = (ref: string): ScriptOutputDocument => {
  const tree = edifactTree();
  const children = (tree.c ?? []).map(
    (n): Node => (n.rec === 'BGM' ? { ...n, f: { ...n.f, '1004': ref } } : n),
  );
  return { editype: 'edifact', messageType: 'ORDERS_D96A', tree: { ...tree, c: children } };
};

interface Hooked {
  world: World;
  /** The code of each hook run, in order. */
  runs: string[];
}

/**
 * Names a filter hook for each leg `seq` in `route.settings.outboundLegFilters` (SPEC-Q-386) and
 * runs hooks in the QuickJS sandbox, mappings still in the world's stub runtime.
 */
async function withFilters(
  world: World,
  filters: Record<number, [code: string, body: string]>,
): Promise<Hooked> {
  const config = await world.adapters.configSnapshots.current(TENANT);
  const entries = Object.entries(filters);
  const bundles = await Promise.all(entries.map(([, [code, body]]) => filterBundle(code, body)));
  await publish(world, {
    mappingBundles: [...config.mappingBundles, ...bundles],
    routes: config.routes.map((r) => ({
      ...r,
      settings: {
        outboundLegFilters: entries.map(([seq, [code]]) => ({
          seq: Number(seq),
          hook: { mapping: code },
        })),
      },
    })),
  });
  const runs: string[] = [];
  const stub = world.adapters.scripts;
  const real = createQuickJsRuntime();
  const scripts: ScriptRuntime = {
    async open(limits) {
      const mappings = await stub.open(limits);
      const hooks = await real.open(limits);
      return {
        run(bundle, input, host) {
          if (input.hook === undefined) return mappings.run(bundle, input, host);
          runs.push(bundle.mappingVersionId.replace(/-v1$/, ''));
          return hooks.run(bundle, input, host);
        },
        async close() {
          await mappings.close();
          await hooks.close();
        },
      };
    },
  };
  const deps = withScripts(world, scripts);
  return { world: { ...world, deps, adapters: { ...world.adapters, scripts } }, runs };
}

/** The channel of each outbound file, by the BGM 1004 of its document. */
const channelsByRef = async (world: World, id: string): Promise<Record<string, string>> => {
  const { files, contents } = await readOutbound(world, id);
  return Object.fromEntries(
    files.map((f, i) => [/BGM\+220\+([^+']+)/.exec(contents[i] ?? '')?.[1], f.channelId]),
  );
};

describe('WP-320 route filter hooks', () => {
  it('CR-030 decision 1 AC1 a filter hook declines a leg and the next leg takes the document', async () => {
    const base = await outboundWorld([order('EU-1'), order('US-2')], { legs: euLegs() });
    const { world, runs } = await withFilters(base, { 1: ['ONLY_EU', ONLY_EU] });
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual([]);
    const { documents, files } = await readOutbound(world, id);
    expect(documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    expect(files).toHaveLength(2);
    expect(await channelsByRef(world, id)).toEqual({ 'EU-1': EU_CHANNEL, 'US-2': OUT_CHANNEL });
    expect(runs).toEqual(['ONLY_EU', 'ONLY_EU']);
  });

  it('REQ-ENG-040 AC2 a hook that declines the only matching leg ends the document NO_OUTBOUND_LEG', async () => {
    const base = await outboundWorld([order('US-2')], { legs: [outLeg()] });
    const { world } = await withFilters(base, { 1: ['NO', NEVER] });
    const { documents, files } = await send(world);
    expect(files).toEqual([]);
    expect(documents).toMatchObject([{ status: 'error', error: { code: 'NO_OUTBOUND_LEG' } }]);
  });

  it('CR-030 decision 1 AC3 hooks run only for legs whose filters match, up to the chosen leg', async () => {
    const legs = [
      outLeg({ id: 'l1', seq: 1, editype: 'x12' }),
      outLeg({ id: 'l2', seq: 2, messageType: 'INVOIC_D96A' }),
      outLeg({ id: 'l3', seq: 3, toPartnerId: SUPPLIER }),
      outLeg({ id: 'l4', seq: 4, toGroupId: GROUP }),
      outLeg({ id: 'l5', seq: 5, testIndicator: true }),
      outLeg({ id: 'l6', seq: 6, channelId: EU_CHANNEL }),
      outLeg({ id: 'l7', seq: 7 }),
    ];
    const base = await outboundWorld([order('EU-1'), order('US-2')], {
      legs,
      partnerGroups: [{ id: GROUP, code: 'G', name: 'G', partnerIds: [SUPPLIER] }],
    });
    const filters: Record<number, [string, string]> = {};
    for (const seq of [1, 2, 3, 4, 5, 7]) filters[seq] = [`H${seq}`, ALWAYS];
    filters[6] = ['H6', ONLY_EU];
    const { world, runs } = await withFilters(base, filters);
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual([]);
    expect(await channelsByRef(world, id)).toEqual({ 'EU-1': EU_CHANNEL, 'US-2': OUT_CHANNEL });
    // EU-1: H6 accepts; US-2: H6 declines, H7 accepts. H1 to H5 never run.
    expect(runs).toEqual(['H6', 'H6', 'H7']);
  });

  it('REQ-ACK-002 AC4 a generated 997 on its partner acknowledgement leg is not filtered', async () => {
    const base = await ackWorld(
      { kind: 'x12-997', when: 'always', outboundLegId: ACK_LEG.id },
      { legs: [ACK_LEG] },
    );
    const { world, runs } = await withFilters(base, { [ACK_LEG.seq]: ['NO', NEVER] });
    const acks = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(acks.documents.map((d) => d.status)).toEqual(['ok']);
    expect(acks.files).toMatchObject([{ channelId: OUT_CHANNEL, messageType: '997' }]);
    expect(runs).toEqual([]);
  });

  it.each([
    ['throws', "throw new Error('no route');"],
    ['returns a string', "return 'yes' as unknown as boolean;"],
  ])(
    'CR-030 decision 3 SPEC-Q-390 AC5 a hook that %s fails only that document with MAPPING_ERROR',
    async (_, body) => {
      const bad = `if ((doc.value('BGM', '1004') ?? '').startsWith('BAD')) { ${body} }\n    return true;`;
      const base = await outboundWorld([order('BAD-1'), order('US-2')], { legs: euLegs() });
      const { world, runs } = await withFilters(base, { 1: ['PICKY', bad] });
      const { id } = await receive(world, ordersFile());
      expect(await processJob(world, id)).toEqual([]);
      const { documents, files } = await readOutbound(world, id);
      const failed = documents.find((d) => d.status === 'error');
      expect(failed?.error).toMatchObject({
        code: 'MAPPING_ERROR',
        details: { hookKind: 'routeFilter', mappingId: 'PICKY-id', versionId: 'PICKY-v1' },
      });
      expect(documents.map((d) => d.status).sort()).toEqual(['error', 'ok']);
      // The failed document does not fall through to leg 2; the other goes out on leg 1.
      expect(files).toHaveLength(1);
      expect(await channelsByRef(world, id)).toEqual({ 'US-2': EU_CHANNEL });
      expect(runs).toEqual(['PICKY', 'PICKY']);
    },
  );

  it('REQ-ENG-040 WP-306b AC6 on a per-run leg accepted documents join the batch, others go on', async () => {
    const base = await outboundWorld([order('EU-1'), order('US-2')], {
      legs: euLegs({ mergePolicy: { kind: 'per-run' } }),
    });
    const { world } = await withFilters(base, { 1: ['ONLY_EU', ONLY_EU] });
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual([]);
    const [parsed] = await documentsOf(world, id);
    const documents = await documentsOf(world, parsed?.id ?? '');
    expect(documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    const outputs = await Promise.all(documents.map((d) => documentsOf(world, d.id)));
    const stages = outputs.map((files) => files.map((f) => [f.stage, f.channelId]));
    // The EU document waits in leg 1's batch; the other is a file of its own on leg 2.
    expect(stages).toEqual(
      expect.arrayContaining([[['translated', EU_CHANNEL]], [['enveloped', OUT_CHANNEL]]]),
    );
  });

  it('REQ-SCR-009 REQ-ENG-004 AC7 a re-run after a crash picks the same legs', async () => {
    // The hook reads the clock: the time the inbound file arrived, not the time of the run.
    const onArrivalDay = `return ctx.now().startsWith('${RECEIVED_DAY}') && (doc.value('BGM', '1004') ?? '').startsWith('EU');`;
    const base = await outboundWorld([order('EU-1'), order('US-2')], { legs: euLegs() });
    const { world } = await withFilters(base, { 1: ['DAY', onArrivalDay] });
    const { id } = await receive(world, ordersFile());
    const { deps } = crashAfter(world, 'tracking.writeChildGroups', 1);
    await processJob(world, id, deps);
    world.adapters.clock.advanceSeconds(2 * 86_400 + LEASE_SECONDS + 1);
    expect(await sweepExpiredLeases(world)).toEqual([id]);
    expect(await processJob(world, id)).toEqual([]);
    const { documents, files } = await readOutbound(world, id);
    expect(documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    expect(files).toHaveLength(2);
    expect(await channelsByRef(world, id)).toEqual({ 'EU-1': EU_CHANNEL, 'US-2': OUT_CHANNEL });
  });

  it('CR-030 context the hook sees the route code, partners, test flag and no envelope numbers', async () => {
    const seen = `const { route, partners, envelope } = ctx;
    return route.code === 'R' && partners.from.code !== '' && partners.to.code !== ''
      && envelope.test === false && envelope.controlRef === undefined
      && envelope.sender === undefined && envelope.receiver === undefined;`;
    const base = await outboundWorld([order('US-2')], { legs: euLegs() });
    const { world } = await withFilters(base, { 1: ['SEEN', seen] });
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual([]);
    expect(await channelsByRef(world, id)).toEqual({ 'US-2': EU_CHANNEL });
    const { documents } = await readOutbound(world, id);
    expect(documents).toMatchObject([{ toPartnerId: BUYER }]);
  });
});
