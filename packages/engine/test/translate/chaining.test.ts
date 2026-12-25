import { childId } from '@spur/domain';
import type { CompiledConfig, CompiledMappingBundle } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { ATTEMPT_LIMIT, LEASE_SECONDS, readCdxIndex } from '../../src/index.ts';
import { readAll } from '../../src/read-all.ts';
import { crashAfter, events, TENANT, type World } from '../framework/support.ts';
import {
  BUYER,
  interchange,
  issuesOf,
  ordersMessage,
  receive,
  SUPPLIER,
  treeOf,
} from '../parse/support.ts';
import {
  bundle,
  jsonOrder,
  mappingSource,
  orderNumber,
  readJob,
  ruleFor,
  runJob,
  stubRuntime,
  type Translated,
  translate,
  translateWorld,
  withScripts,
} from './support.ts';

const orders = (...refs: string[]) => interchange(refs.map((r) => ordersMessage(r)));
const JSON_TYPE = { editype: 'json', messageType: 'acme_order_v1' } as const;
const FIRST = { mappingId: 'm1', versionId: 'm1-v3' };
const SECOND = { mappingId: 'm2', versionId: 'm2-v3' };

/** A JSON to JSON mapping with this body. `n` is the order number it was given. */
const chainedSource = (body: string): string => `import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping({
  from: { editype: 'json', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const n = inn.require('header', 'orderNumber');
    const order = (orderNumber: string) => {
      const out = ctx.newDoc();
      out.set('header', { orderNumber, orderDate: '2026-12-21' });
      return out;
    };
${body}
  },
});
`;

/** `m1` translates the ORDERS; `chained` holds a body per `alt`, for `m2`, `m3` and so on. */
async function chainWorld(
  first: string,
  chained: Record<string, string>,
  config: (bundles: CompiledMappingBundle[]) => Partial<CompiledConfig> = () => ({}),
): Promise<World> {
  const root = await bundle(mappingSource(first));
  const alts = Object.keys(chained);
  const others = await Promise.all(
    Object.values(chained).map((body, i) =>
      bundle(chainedSource(body), { id: `m${i + 2}`, from: JSON_TYPE }),
    ),
  );
  const mappingBundles = [root, ...others];
  return translateWorld(
    root,
    {},
    {
      mappingBundles,
      translationRules: [
        ruleFor(root),
        ...others.map((b, i) => ruleFor(b, { alt: alts[i] ?? '' })),
      ],
      ...config(mappingBundles),
    },
  );
}

const numbersOf = async (world: World, { outputs }: Translated) =>
  Promise.all(outputs.flat().map(async (o) => orderNumber(await treeOf(world, o))));

const counter = (world: World) => world.adapters.tracking.getCounter(TENANT, 'invoice');
const state = async (world: World, key: string) =>
  (await world.adapters.tracking.getState(TENANT, 'ns', key))?.value;

describe('chained outputs', () => {
  it('REQ-SCR-010 AC1 a mapping chained by alt makes the outbound documents, with its own version', async () => {
    const world = await chainWorld(`ctx.setBusinessRef(po); ctx.chain(order(po), { alt: 'b' });`, {
      a: `return order('wrong');`,
      b: `return order(n + '-B');`,
    });
    const found = await translate(world, orders('1'));
    const [document] = found.documents;
    expect(document).toMatchObject({
      status: 'ok',
      mappingVersionId: 'm1-v3',
      businessRef: 'PO-1',
    });
    expect(found.outputs[0]).toMatchObject([
      {
        id: childId(document?.id ?? '', 'translated', 0),
        kind: 'document',
        direction: 'out',
        stage: 'translated',
        status: 'queued',
        mappingVersionId: 'm3-v3',
        parentIds: [document?.id],
        fromPartnerId: SUPPLIER,
        toPartnerId: BUYER,
        businessRef: 'PO-1',
      },
    ]);
    expect(await numbersOf(world, found)).toEqual(['PO-1-B']);
    // The chained document itself is not stored.
    const object = await readAll(await world.adapters.blobs.get(document?.tree?.key ?? ''));
    // Each followed by the `output` record that names its grammar (WP-324).
    expect(readCdxIndex(object).map((r) => r.kind)).toEqual(['tree', 'output', 'output', 'output']);
    expect(world.metrics.filter((m) => 'DocumentsTranslated' in m)).toMatchObject([
      { DocumentsTranslated: 1 },
    ]);
  });

  it('REQ-SCR-010 AC1 every output records the mapping that made it, in depth-first order', async () => {
    const world = await chainWorld(
      `ctx.chain(order('x')); ctx.chain(order('y')); ctx.emit(order('emitted')); return order('own');`,
      {
        '': `if (n === 'x') ctx.chain(order('deep'), { alt: 'c' }); return order(n);`,
        c: `ctx.setBusinessRef('C'); return order(n);`,
      },
    );
    const found = await translate(world, orders('1'));
    expect(await numbersOf(world, found)).toEqual(['own', 'emitted', 'x', 'deep', 'y']);
    const parent = found.documents[0]?.id ?? '';
    expect(found.outputs[0]?.map((o) => [o.id, o.mappingVersionId])).toEqual(
      ['m1-v3', 'm1-v3', 'm2-v3', 'm3-v3', 'm2-v3'].map((version, i) => [
        childId(parent, 'translated', i),
        version,
      ]),
    );
    expect(found.outputs[0]?.map((o) => o.businessRef)).toEqual([
      undefined,
      undefined,
      undefined,
      'C',
      undefined,
    ]);
  });

  it('REQ-ENG-030 REQ-PRT-010 a chained mapping gets the same partners, route and envelope', async () => {
    const show = `[ctx.route.code, ctx.partners.from.code, ctx.partners.to.code,
      ctx.envelope.controlRef, ctx.now()].join('|')`;
    const world = await chainWorld(
      `ctx.chain(order(po));
       ctx.emit(order('1'), { businessRef: ${show} });`,
      { '': `ctx.emit(order('2'), { businessRef: ${show} });` },
      ([root, second]) => ({
        translationRules: [
          ruleFor(root as CompiledMappingBundle),
          ruleFor(second as CompiledMappingBundle, { fromPartnerId: BUYER, toPartnerId: SUPPLIER }),
        ],
      }),
    );
    const { outputs } = await translate(world, orders('7'));
    const refs = outputs[0]?.map((o) => o.businessRef);
    expect(refs).toEqual(Array(2).fill('R|BUYER|SUPPLIER|7|2026-12-23T10:00:00.000Z'));
  });

  it('REQ-SCR-009 every run of a chain draws its own repeatable random numbers', async () => {
    const draw = `order(String(Math.random()).slice(0, 30))`;
    const world = await chainWorld(
      `ctx.chain(order('x')); ctx.chain(order('y')); return ${draw};`,
      { '': `return ${draw};` },
    );
    const { runtime, inputs } = recording(world);
    const deps = withScripts(world, runtime);
    const { id } = await receive(world, orders('1'));
    await runJob(world, id, { deps });
    const found = await readJob(world, id);
    expect(new Set(await numbersOf(world, found)).size).toBe(3);
    const parent = found.documents[0]?.id;
    expect(inputs).toEqual([
      { chainDepth: 0, randomSeed: parent },
      { chainDepth: 1, randomSeed: `${parent}/0` },
      { chainDepth: 1, randomSeed: `${parent}/1` },
    ]);
  });
});

/** The world's sandbox, noting the depth and seed of every run. */
function recording(world: World) {
  const inputs: { chainDepth: number; randomSeed: string }[] = [];
  const { scripts } = world.adapters;
  const runtime: typeof scripts = {
    async open(limits) {
      const session = await scripts.open(limits);
      return {
        run: (b, input, host) => {
          inputs.push({ chainDepth: input.chainDepth, randomSeed: input.randomSeed });
          return session.run(b, input, host);
        },
        close: () => session.close(),
      };
    },
  };
  return { runtime, inputs };
}

describe('chain limits', () => {
  /** The document goes through `hops` chained mappings, each of which counts one down. */
  const countdown = (hops: number) =>
    chainWorld(`ctx.chain(order('${hops}')); return order('own');`, {
      '': `if (n === '1') return order('end');
           ctx.chain(order(String(Number(n) - 1)));`,
    });

  it('REQ-SCR-003 AC2 a chain of depth 5 succeeds', async () => {
    const world = await countdown(5);
    const found = await translate(world, orders('1'));
    expect(found.documents[0]?.status).toBe('ok');
    expect(await numbersOf(world, found)).toEqual(['own', 'end']);
  });

  it('REQ-SCR-003 AC2 a chain of depth 6 fails with MAPPING_LIMIT and no outputs', async () => {
    const world = await countdown(6);
    const { file, documents, outputs } = await translate(world, orders('1'));
    expect(file.status).toBe('ok');
    expect(documents[0]).toMatchObject({
      status: 'error',
      mappingVersionId: 'm2-v3',
      error: {
        code: 'MAPPING_LIMIT',
        message: expect.stringContaining('maxChainDepth'),
        details: { ...SECOND, chainStep: 6, chainPath: [0, 0, 0, 0, 0] },
      },
    });
    expect(outputs).toEqual([[]]);
  });

  const limits = (maxOutputDocuments: number) => ({
    memoryBytes: 64 * 1024 * 1024,
    cpuMillis: 5_000,
    stackBytes: 1024 * 1024,
    maxOutputDocuments,
    maxChainDepth: 5,
    maxStateWrites: 1_000,
  });

  it('REQ-SCR-003 Q-246 AC3 chained, emitted and returned documents of one run share the limit', async () => {
    const world = await chainWorld(
      `ctx.chain(order('c')); ctx.emit(order('e')); return [order('r1'), order('r2')];`,
      { '': '' },
    );
    const over = await translate(world, orders('1'), { limits: limits(3) });
    expect(over.documents[0]?.error).toMatchObject({ code: 'MAPPING_LIMIT', details: FIRST });
    expect(over.outputs).toEqual([[]]);
    const within = await translate(world, orders('1'), { limits: limits(4) });
    expect(within.outputs[0]).toHaveLength(3);
  });

  it('REQ-SCR-003 Q-246 Q-277 AC3 the runs of one chain share the limit', async () => {
    const world = await chainWorld(
      `ctx.chain(order('c')); ctx.emit(order('e')); return order('r');`,
      { '': `return [order('1'), order('2')];` },
    );
    const over = await translate(world, orders('1', '2'), { limits: limits(4) });
    for (const document of over.documents) {
      expect(document.error).toMatchObject({
        code: 'MAPPING_LIMIT',
        details: { ...SECOND, chainStep: 2, chainPath: [0], limit: 4 },
      });
    }
    expect(over.outputs).toEqual([[], []]);
    // The budget is per input document, so the second one starts again.
    const within = await translate(world, orders('1', '2'), { limits: limits(5) });
    expect(within.outputs.map((o) => o.length)).toEqual([4, 4]);
  });
});

describe('failures inside a chain', () => {
  it('REQ-PRT-010 AC4 a chained document without a rule fails the input with NO_TRANSLATION', async () => {
    const world = await chainWorld(
      `ctx.chain(order('a')); ctx.chain(order('b'), { alt: 'nope' }); return order(po);`,
      { '': 'return order(n);' },
    );
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]).toMatchObject({
      status: 'error',
      stage: 'parsed',
      // The mapping that asked for the missing translation.
      mappingVersionId: 'm1-v3',
      error: {
        code: 'NO_TRANSLATION',
        message: 'No translation rule matches the chained document',
        details: { ...JSON_TYPE, alt: 'nope', chainStep: 2, chainPath: [1] },
      },
    });
    expect(outputs).toEqual([[]]);
  });

  it('REQ-SCR-006 Q-139 AC5 a failure in step 2 commits none of the side effects of step 1', async () => {
    const body = `ctx.counters.next('invoice'); if (n === 'PO-1') throw new Error('boom');
      return order(ctx.counters.next('invoice'));`;
    const world = await chainWorld(
      `ctx.counters.next('invoice'); ctx.state.set('ns', po, 1); ctx.chain(order(po));
       return order('own');`,
      { '': body },
    );
    const found = await translate(world, orders('1', '2'));
    const line = chainedSource(body)
      .split('\n')
      .findIndex((l) => l.includes('boom'));
    expect(found.documents).toMatchObject([
      {
        status: 'error',
        mappingVersionId: 'm2-v3',
        error: {
          code: 'MAPPING_ERROR',
          details: { ...SECOND, line: line + 1, chainStep: 2, chainPath: [0] },
        },
      },
      { status: 'ok' },
    ]);
    expect(await state(world, 'PO-1')).toBeUndefined();
    expect(await state(world, 'PO-2')).toBe(1);
    // The document after it starts at 1: its step 1 takes 1, its step 2 takes 2 and 3.
    expect(await numbersOf(world, found)).toEqual(['own', '3']);
    expect(await counter(world)).toBe(3n);
  });

  it('REQ-SCR-006 AC5 ctx.fail in a chained mapping fails the input with its tenant code', async () => {
    const world = await chainWorld(`ctx.counters.next('invoice'); ctx.chain(order(po));`, {
      '': `ctx.fail('NO_QTY', 'no quantity');`,
    });
    const { documents } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({
      code: 'MAPPING_FAILED',
      tenantCode: 'NO_QTY',
      details: { ...SECOND, chainStep: 2 },
    });
    expect(await counter(world)).toBeNull();
  });

  it('SERIALIZE_INVALID AC5 an invalid output of a chained mapping names its step', async () => {
    const world = await chainWorld(
      `ctx.counters.next('invoice'); ctx.chain(order(po)); return order(po);`,
      { '': `const bad = order(n); bad.set('header', { orderDate: 'tomorrow' }); return bad;` },
    );
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({
      code: 'SERIALIZE_INVALID',
      details: { ...SECOND, chainStep: 2, chainPath: [0], output: 0 },
    });
    expect(issuesOf(documents[0])).toMatchObject([{ field: 'orderDate' }]);
    expect(outputs).toEqual([[]]);
    expect(await counter(world)).toBeNull();
  });

  it('REQ-SCR-006 Q-270 AC5 a sandbox failure in step 2 is retried, then fails the input', async () => {
    const world = await chainWorld('', { '': '' });
    let runs = 0;
    const { runtime } = stubRuntime(() => {
      runs += 1;
      if (runs % 2 === 0) throw new Error('worker died');
      const counters = [{ key: 'invoice', callIndex: 0, value: 1n }];
      return { chained: [jsonOrder('1')], sideEffects: { counters, state: [] } };
    });
    const deps = withScripts(world, runtime);
    const { id } = await receive(world, orders('1'));
    expect(await runJob(world, id, { deps })).toEqual(['m1']);
    expect(await runJob(world, id, { deps, receiveCount: ATTEMPT_LIMIT })).toEqual([]);
    const { documents } = await readJob(world, id);
    expect(documents[0]?.error).toMatchObject({
      code: 'INTERNAL',
      details: { ...SECOND, chainStep: 2 },
    });
    expect(await counter(world)).toBeNull();
  });
});

describe('side effects of a chain', () => {
  const SHARED = {
    first: `const own = ctx.counters.next('invoice');
      ctx.state.set('ns', 'a', 'first'); ctx.state.set('ns', 'gone', 1);
      ctx.chain(order(own));`,
    second: `const seen = ctx.state.get<string>('ns', 'a');
      ctx.state.set('ns', 'a', 'second'); ctx.state.delete('ns', 'gone');
      return order([n, ctx.counters.next('invoice'), seen].join('/'));`,
  };

  it('REQ-SCR-006 REQ-SCR-007 a step sees the counters and state of the steps before it', async () => {
    const world = await chainWorld(SHARED.first, { '': SHARED.second });
    // The second file finds the entries of the first in the store.
    for (const expected of [
      ['1/2/first', '3/4/first'],
      ['5/6/first', '7/8/first'],
    ]) {
      const found = await translate(world, orders('1', '2'));
      expect(found.failed).toEqual([]);
      expect(await numbersOf(world, found)).toEqual(expected);
    }
    expect(await counter(world)).toBe(8n);
    expect(await state(world, 'a')).toBe('second');
    expect(await state(world, 'gone')).toBeUndefined();
  });

  it('REQ-SCR-007 a re-run after a crash gives every step the number it was allocated', async () => {
    const world = await chainWorld(
      `const own = ctx.counters.next('invoice'); ctx.chain(order(own));`,
      { '': `return order(n + '/' + ctx.counters.next('invoice'));` },
    );
    const { tracking } = world.adapters;
    const { id } = await receive(world, orders('1'));
    await runJob(world, id, { deps: crashAfter(world, 'tracking.commitSideEffects').deps });
    expect(await counter(world)).toBe(2n);
    await tracking.allocateCounter(TENANT, 'invoice', { artifactId: id, callIndex: 0 });
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    expect(await runJob(world, id)).toEqual([]);
    const found = await readJob(world, id);
    expect(await numbersOf(world, found)).toEqual(['1/2']);
    const made = await tracking.listCounterAllocations(TENANT, found.documents[0]?.id ?? '');
    expect(made.map((a) => [a.callIndex, a.value])).toEqual([
      [0, 1n],
      [1, 2n],
    ]);
    expect(await counter(world)).toBe(3n);
  });

  it('REQ-ENG-005 Q-271 Q-277 AC5 the steps of a chain share the 100 items of one commit', async () => {
    const writes = (from: number) =>
      `for (let i = 0; i < 60; i++) ctx.state.set('ns', 'k' + (${from} + i), i);`;
    const run = async (from: number) => {
      const world = await chainWorld(`${writes(0)} ctx.chain(order(po));`, { '': writes(from) });
      return { world, ...(await translate(world, orders('1'))) };
    };
    const over = await run(60);
    expect(over.documents[0]?.error).toMatchObject({
      code: 'MAPPING_LIMIT',
      details: { ...SECOND, chainStep: 2, items: 120, limit: 100 },
    });
    expect(await state(over.world, 'k0')).toBeUndefined();
    // Two steps that write one key need one item.
    expect((await run(0)).documents[0]?.status).toBe('ok');
  });
});

describe('ctx.skip in a chain', () => {
  it('REQ-ENG-030 Q-277 drops that document and its side effects, not the rest', async () => {
    const world = await chainWorld(
      `ctx.chain(order('x')); ctx.chain(order('y')); return order('own');`,
      { '': `ctx.counters.next('invoice'); if (n === 'x') ctx.skip('no x'); return order(n);` },
    );
    const found = await translate(world, orders('1'));
    expect(found.documents[0]).toMatchObject({ status: 'ok', mappingVersionId: 'm1-v3' });
    expect(await numbersOf(world, found)).toEqual(['own', 'y']);
    expect(await counter(world)).toBe(1n);
    expect(world.lines.map((l) => l.message)).toContain('translate.chained_document_skipped');
    expect(JSON.stringify(world.lines)).not.toContain('no x');
  });

  it('REQ-ENG-030 Q-023 Q-277 without any output the input is discarded with the reason', async () => {
    const world = await chainWorld(`ctx.counters.next('invoice'); ctx.chain(order(po));`, {
      '': `ctx.skip('not for us');`,
    });
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]).toMatchObject({ status: 'discarded', mappingVersionId: 'm1-v3' });
    expect(await events(world, documents[0]?.id ?? '')).toMatchObject([
      { code: 'SKIPPED', message: 'not for us' },
    ]);
    expect(outputs).toEqual([[]]);
    expect(await counter(world)).toBeNull();
  });
});
