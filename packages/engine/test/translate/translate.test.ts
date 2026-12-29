import { asDocumentJob, childId, type JobChunk } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  ACK_NOT_TRANSLATED_EVENT_CODE,
  ATTEMPT_LIMIT,
  CdxWriter,
  counterConflictDelay,
  createProcessStage,
  createQueueHandler,
  createTranslateStep,
  LEASE_SECONDS,
  readCdxIndex,
} from '../../src/index.ts';
import { readAll } from '../../src/read-all.ts';
import {
  COMMIT_STEPS,
  crashAfter,
  drain,
  events,
  jobFor,
  loseSideEffectCommits,
  RUN,
  sweepExpiredLeases,
  TENANT,
  type World,
} from '../framework/support.ts';
import {
  BUYER,
  interchange,
  issuesOf,
  leg,
  ordersMessage,
  PARTNERS,
  ROUTE,
  receive,
  SUPPLIER,
  treeOf,
} from '../parse/support.ts';
import {
  bodyWorld,
  bundle,
  jsonOrder,
  mappingSource,
  orderNumber,
  publish,
  type RunOptions,
  readJob,
  ruleFor,
  runJob,
  sampleSource,
  stubRuntime,
  translate,
  translateWorld,
  withScripts,
} from './support.ts';

const orders = (...refs: string[]) => interchange(refs.map((r) => ordersMessage(r)));
const MAPPING = { mappingId: 'm1', versionId: 'm1-v3' };
const COUNT = `const n = ctx.counters.next('invoice'); return order(n);`;

const numbersOf = async (world: World, outputs: Parameters<typeof treeOf>[1][][]) =>
  Promise.all(outputs.flat().map(async (o) => orderNumber(await treeOf(world, o))));

const allocated = async (world: World, id: string | undefined) =>
  (await world.adapters.tracking.listCounterAllocations(TENANT, id ?? '')).map((a) => a.value);

async function object(world: World, key: string | undefined): Promise<Buffer> {
  return readAll(await world.adapters.blobs.get(key ?? ''));
}

describe('outputs', () => {
  it('REQ-SCR-010 REQ-PRT-003 AC1 AC9 the section 10 example gives one outbound document in the same chunk object', async () => {
    const world = await translateWorld(await bundle(sampleSource('edifact-orders-to-json')));
    const { failed, file, documents, outputs } = await translate(world, orders('1'));
    expect(failed).toEqual([]);
    expect(file.status).toBe('ok');
    expect(documents).toMatchObject([
      { status: 'ok', stage: 'parsed', businessRef: 'PO-1', mappingVersionId: 'm1-v3' },
    ]);
    const [output] = outputs[0] ?? [];
    expect(outputs[0]).toHaveLength(1);
    expect(output).toMatchObject({
      kind: 'document',
      direction: 'out',
      stage: 'translated',
      status: 'queued',
      editype: 'json',
      messageType: 'acme_order_v1',
      mappingVersionId: 'm1-v3',
      businessRef: 'PO-1',
      routeId: ROUTE,
      // The reply flow: back to the sender, from the partner the document was addressed to.
      toPartnerId: BUYER,
      fromPartnerId: SUPPLIER,
      parentIds: [documents[0]?.id],
    });
    expect(output?.tree?.key).toBe(documents[0]?.tree?.key);
    if (output === undefined) throw new Error('no output');
    expect(await treeOf(world, output)).toMatchObject({
      c: [
        {
          rec: 'header',
          f: { orderNumber: 'PO-1', orderDate: '2026-12-21', buyer: { id: 'BUYER' } },
        },
        { rec: 'lines', c: [{ rec: 'line', f: { item: 'ITEM', quantity: '1' } }] },
      ],
    });
    expect(world.metrics.filter((m) => 'DocumentsTranslated' in m)).toMatchObject([
      { DocumentsTranslated: 1 },
    ]);
    expect(world.metrics.filter((m) => 'MappingDurationMs' in m)).toHaveLength(1);
  });

  it('REQ-ENG-004 AC2 two outputs get deterministic ids, and a re-run creates no more', async () => {
    const world = await bodyWorld(`return [order(po + '-A'), order(po + '-B')];`);
    const { id } = await receive(world, orders('1'));
    await runJob(world, id, { deps: crashAfter(world, 'tracking.writeChildGroups').deps });
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    expect(await sweepExpiredLeases(world)).toEqual([id]);
    expect(await runJob(world, id)).toEqual([]);
    const { documents, outputs } = await readJob(world, id);
    const parent = documents[0]?.id ?? '';
    expect(outputs[0]?.map((o) => o.id)).toEqual(
      [0, 1].map((i) => childId(parent, 'translated', i)),
    );
    expect(await numbersOf(world, outputs)).toEqual(['PO-1-A', 'PO-1-B']);
  });

  it('REQ-PRT-003 AC9 emit names the receiver, reference and target of a document', async () => {
    const world = await bodyWorld(
      `ctx.setBusinessRef(po);
       ctx.emit(order('X'), { toPartner: 'SUPPLIER', businessRef: 'REF' });
       return order('Y');`,
    );
    const { outputs } = await translate(world, orders('1'));
    // Returned documents come first, then emitted ones.
    expect(outputs[0]).toMatchObject([
      { toPartnerId: BUYER, businessRef: 'PO-1' },
      { toPartnerId: SUPPLIER, businessRef: 'REF' },
    ]);
  });

  it('REQ-PRT-003 Q-770 each emitted document keeps the reference set before its emit', async () => {
    const world = await bodyWorld(
      `ctx.emit(order('W'));
       ctx.setBusinessRef('A');
       ctx.emit(order('X'));
       ctx.emit(order('Y'));
       ctx.setBusinessRef('B');
       ctx.emit(order('Z'));
       return order('R');`,
    );
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]?.businessRef).toBe('B');
    // The returned document and the one emitted before any reference take the run's last one.
    expect(outputs[0]?.map((o) => o.businessRef)).toEqual(['B', 'B', 'A', 'A', 'B']);
  });

  it('REQ-PRT-003 AC9 a receiver that is no active partner fails the document', async () => {
    const world = await bodyWorld(`ctx.emit(order('X'), { toPartner: 'NOBODY' });`);
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({
      code: 'PARTNER_UNKNOWN',
      details: { ...MAPPING, output: 0 },
    });
    expect(outputs).toEqual([[]]);
  });

  it('REQ-ENG-030 the mapping sees route, partners, envelope and the time the file arrived', async () => {
    const world = await bodyWorld(
      `const { envelope: e, partners: p, route } = ctx;
       ctx.setBusinessRef([route.code, p.from.code, p.to.code, e.controlRef, e.test,
         e.sender?.value, e.receiver?.qualifier, ctx.now()].join('|'));`,
    );
    const { documents } = await translate(world, orders('7'));
    expect(documents[0]?.businessRef).toBe(
      'R|BUYER|SUPPLIER|7|false|SPURBUYER|ZZ|2026-12-23T10:00:00.000Z',
    );
  });

  it('REQ-ENG-030 a mapping that returns nothing leaves the document ok without children', async () => {
    const world = await bodyWorld('');
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]?.status).toBe('ok');
    expect(outputs).toEqual([[]]);
  });

  it('REQ-SCR-009 AC10 two runs of one input give byte-identical chunk objects', async () => {
    const world = await bodyWorld(
      `return [order(String(Math.random()).slice(0, 30)), order(ctx.now().slice(0, 30))];`,
    );
    const { id, createdAt } = await receive(world, orders('1', '2'));
    const { deps } = crashAfter(world, 'blobs.put');
    const again = {
      ...world,
      adapters: { ...world.adapters, blobs: (await bodyWorld('')).adapters.blobs },
    };
    const file = await world.adapters.tracking.getArtifact(TENANT, id);
    const key = file?.blob?.key ?? '';
    await again.adapters.blobs.put(key, await object(world, key), {
      tenantId: TENANT,
      artifactId: id,
      contentType: 'x/y',
    });
    await runJob(world, id, { deps });
    // The second run starts later and writes to an empty store.
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    expect(world.adapters.clock.now().toISOString()).not.toBe(createdAt);
    await runJob(world, id, { deps: { ...world.deps, adapters: again.adapters } });
    const { outputs } = await readJob(again, id);
    const chunk = outputs[0]?.[0]?.tree?.key;
    expect(await object(again, chunk)).toEqual(await object(world, chunk));
    const [first, second] = await numbersOf(again, outputs);
    expect([first, second]).toEqual([expect.stringMatching(/^0\.\d+/), '2026-12-23T10:00:00.000Z']);
  });

  it('REQ-BLOB-004 Q-265 AC6b 500 documents with an output each fit in one chunk object', async () => {
    const world = await bodyWorld('');
    const { runtime } = stubRuntime((id) => ({ outputs: [jsonOrder(id.slice(0, 30))] }));
    const refs = Array.from({ length: 500 }, (_, i) => String(i + 1));
    const { file, outputs } = await translate(world, orders(...refs), {
      deps: withScripts(world, runtime),
    });
    expect(file.status).toBe('ok');
    const keys = new Set(outputs.flat().map((o) => o.tree?.key));
    expect(keys.size).toBe(1);
    const index = readCdxIndex(await object(world, [...keys][0]));
    expect(index.filter((r) => r.kind === 'tree')).toHaveLength(500);
    // Each tree and output is followed by the `output` record that names its grammar (WP-324).
    expect(index.filter((r) => r.kind === 'output')).toHaveLength(1500);
  });

  it('section 8 a passthrough route is not translated', async () => {
    const world = await bodyWorld(`return order(po);`);
    const { routes } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, { routes: routes.map((r) => ({ ...r, mode: 'passthrough' })) });
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]?.status).toBe('queued');
    expect(outputs).toEqual([[]]);
  });
});

describe('skip and fail', () => {
  it('REQ-ENG-030 Q-023 AC3 ctx.skip discards the input and records the reason', async () => {
    const world = await bodyWorld(`ctx.counters.next('invoice'); ctx.skip('not for us');`);
    const complete = vi.spyOn(world.adapters.tracking, 'completeStage');
    const { file, documents, outputs } = await translate(world, orders('1'));
    expect(file.status).toBe('ok');
    expect(documents[0]?.status).toBe('discarded');
    const id = documents[0]?.id ?? '';
    expect(complete).toHaveBeenCalledWith(TENANT, id, { status: 'discarded', expectVersion: 2 });
    expect(await events(world, id)).toMatchObject([
      { level: 'info', code: 'SKIPPED', message: 'not for us' },
    ]);
    expect(outputs).toEqual([[]]);
    expect(await world.adapters.tracking.getCounter(TENANT, 'invoice')).toBeNull();
  });

  it('REQ-SCR-006 AC4 AC6 ctx.fail gives MAPPING_FAILED with the tenant code and no side effects', async () => {
    const world = await bodyWorld(
      `ctx.counters.next('invoice');
       ctx.state.set('ns', 'k', 1);
       ctx.emit(order(po));
       ctx.fail('NO_ORDER_QTY', 'line 1 has no quantity');`,
    );
    const { file, documents, outputs } = await translate(world, orders('1'));
    expect(file.status).toBe('ok');
    expect(documents[0]).toMatchObject({
      status: 'error',
      stage: 'parsed',
      mappingVersionId: 'm1-v3',
      error: {
        code: 'MAPPING_FAILED',
        tenantCode: 'NO_ORDER_QTY',
        message: 'line 1 has no quantity',
        details: MAPPING,
      },
    });
    expect(outputs).toEqual([[]]);
    const { tracking } = world.adapters;
    expect(await tracking.getCounter(TENANT, 'invoice')).toBeNull();
    expect(await tracking.getState(TENANT, 'ns', 'k')).toBeNull();
    expect(world.metrics).toContainEqual(
      expect.objectContaining({ Errors: 1, Code: 'MAPPING_FAILED' }),
    );
  });
});

describe('mapping errors', () => {
  it('REQ-SCR-008 Q-139 AC5 a throwing mapping gives MAPPING_ERROR at its TypeScript line', async () => {
    const body = `    const limit: number = 1;\n    if (limit) throw new Error('boom');`;
    const world = await bodyWorld(body);
    const { documents } = await translate(world, orders('1'));
    const lines = mappingSource(body).split('\n');
    const line = lines.findIndex((l) => l.includes('boom')) + 1;
    expect(documents[0]?.error).toMatchObject({
      code: 'MAPPING_ERROR',
      details: { ...MAPPING, line, column: expect.any(Number) },
    });
  });

  it.each<[string, string, string, RunOptions?]>([
    ['MAPPING_TIMEOUT', 'an infinite loop', 'for (;;) {}'],
    [
      'MAPPING_MEMORY',
      'a memory bomb',
      // The bomb reaches the 64 MB cap in a few 8 MB allocations, so little CPU is spent before it.
      // The CPU budget is the worker thread's CPU time (Q-288), so a loaded runner does not turn
      // the memory breach into a timeout: the default limits hold.
      `const all: Uint8Array[] = []; for (;;) all.push(new Uint8Array(8 * 1024 * 1024).fill(1));`,
    ],
    [
      'MAPPING_LIMIT',
      '10,001 outputs',
      `const one = ctx.newDoc(); for (let i = 0; i <= 10_000; i++) ctx.emit(one);`,
    ],
    ['FIELD_MISSING', 'a missing required field', `inn.require('BGM', '9999');`],
  ])(
    'REQ-SCR-003 Q-246 Q-247 AC5 %s for %s, and the next document still runs',
    async (code, _what, bad, options) => {
      const world = await bodyWorld(`if (po === 'PO-1') { ${bad} }\n return order(po);`);
      const { documents, outputs } = await translate(world, orders('1', '2'), options);
      expect(documents).toMatchObject([
        { status: 'error', error: { code, details: MAPPING } },
        { status: 'ok' },
      ]);
      expect(outputs.map((o) => o.length)).toEqual([0, 1]);
    },
  );

  it('SERIALIZE_INVALID AC11 an output that breaks the target grammar names the issue paths', async () => {
    const world = await bodyWorld(
      `ctx.counters.next('invoice');
       const bad = order('B');
       bad.set('header', { orderDate: 'tomorrow' });
       return [order('A'), bad];`,
    );
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({
      code: 'SERIALIZE_INVALID',
      details: { ...MAPPING, output: 1, issueCount: 1 },
    });
    expect(issuesOf(documents[0])).toMatchObject([
      { code: 'SERIALIZE_INVALID', path: 'header[1]', field: 'orderDate' },
    ]);
    expect(outputs).toEqual([[]]);
    expect(await world.adapters.tracking.getCounter(TENANT, 'invoice')).toBeNull();
  });

  it('REQ-TRK-004 AC11 issues over 4 KB are stored beside the chunk object', async () => {
    const world = await bodyWorld(
      `const bad = order('B');
       for (let i = 0; i < 100; i++) bad.add('lines').add('line', { item: 'x'.repeat(40) });
       return bad;`,
    );
    const { documents } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({
      code: 'SERIALIZE_INVALID',
      details: { ...MAPPING, output: 0, ref: { key: expect.stringContaining('.issues-') } },
    });
  });

  it('REQ-ENG-030 an output of a type without a grammar is CONFIG_INVALID', async () => {
    const world = await bodyWorld(`return ctx.newDoc({ editype: 'json', messageType: 'nope' });`);
    const { documents } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { ...MAPPING, output: 0, messageType: 'nope' },
    });
  });
});

describe('translation rules', () => {
  it('REQ-PRT-010 AC9 a document no rule matches ends in NO_TRANSLATION and opens no session', async () => {
    const mapping = await bundle(mappingSource('return order(po);'));
    const translationRules = [ruleFor(mapping, { fromPartnerId: SUPPLIER })];
    const world = await translateWorld(mapping, {}, { translationRules });
    const { runtime, sessions } = stubRuntime(() => ({}));
    const { documents } = await translate(world, orders('1'), {
      deps: withScripts(world, runtime),
    });
    expect(documents[0]).toMatchObject({ status: 'error', error: { code: 'NO_TRANSLATION' } });
    expect(sessions.opened).toBe(0);
  });

  it('Q-285 AC5 REQ-ENG-030 a document that is no acknowledgement and has no rule still ends in NO_TRANSLATION', async () => {
    const mapping = await bundle(mappingSource('return order(po);'));
    const world = await translateWorld(mapping, {}, { translationRules: [] });
    const { file, documents } = await translate(world, orders('1'));
    expect(file.status).toBe('ok');
    expect(documents[0]).toMatchObject({ status: 'error', error: { code: 'NO_TRANSLATION' } });
    expect((await events(world, documents[0]?.id ?? '')).map((e) => e.code)).not.toContain(
      ACK_NOT_TRANSLATED_EVENT_CODE,
    );
  });

  it('REQ-PRT-010 Q-262 two equal rules end in AMBIGUOUS_TRANSLATION', async () => {
    const mapping = await bundle(mappingSource('return order(po);'));
    const translationRules = [ruleFor(mapping, { id: 'a' }), ruleFor(mapping, { id: 'b' })];
    const world = await translateWorld(mapping, {}, { translationRules });
    const { documents } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({
      code: 'AMBIGUOUS_TRANSLATION',
      details: { ruleIds: ['a', 'b'] },
    });
  });

  it('REQ-SCR-010 a rule on a version missing from the snapshot is CONFIG_INVALID', async () => {
    const mapping = await bundle(mappingSource('return order(po);'));
    const world = await translateWorld(mapping, {}, { mappingBundles: [] });
    const { documents } = await translate(world, orders('1'));
    expect(documents[0]?.error).toMatchObject({ code: 'CONFIG_INVALID', details: MAPPING });
  });

  it('REQ-ARC-006 a new snapshot version replaces the indexed rules', async () => {
    const mapping = await bundle(mappingSource('return order(po);'));
    const world = await translateWorld(mapping);
    expect((await translate(world, orders('1'))).documents[0]?.status).toBe('ok');
    await publish(world, { translationRules: [] });
    const after = await translate(world, orders('1'));
    expect(after.documents[0]?.error?.code).toBe('NO_TRANSLATION');
  });
});

describe('side effects', () => {
  it('WP-713 CR-042 open point 7 a script state write to a sys. namespace is MAPPING_ERROR naming it', async () => {
    const world = await bodyWorld(
      `ctx.state.set('ns', 'k', 1); ctx.state.set('sys.alerts', 'r1', 'x'); return order(po);`,
    );
    const { documents, outputs } = await translate(world, orders('1'));
    expect(documents[0]).toMatchObject({
      status: 'error',
      error: { code: 'MAPPING_ERROR', details: { namespace: 'sys.alerts' } },
    });
    expect(documents[0]?.error?.message).toContain('sys.alerts');
    expect(outputs).toEqual([[]]);
    const { tracking } = world.adapters;
    expect(await tracking.getState(TENANT, 'sys.alerts', 'r1')).toBeNull();
    expect(await tracking.getState(TENANT, 'ns', 'k')).toBeNull();
  });

  it('REQ-SCR-006 REQ-SCR-007 AC6 counters and state commit once, and a retry repeats the number', async () => {
    const world = await bodyWorld(
      `const n = ctx.counters.next('invoice'); ctx.state.set('orders', po, n); return order(n);`,
    );
    const { tracking } = world.adapters;
    const { id } = await receive(world, orders('1'));
    await runJob(world, id, { deps: crashAfter(world, 'tracking.commitSideEffects').deps });
    // Another job takes the next number before the re-run.
    await tracking.allocateCounter(TENANT, 'invoice', { artifactId: id, callIndex: 0 });
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    expect(await runJob(world, id)).toEqual([]);
    const { documents, outputs } = await readJob(world, id);
    expect(await numbersOf(world, outputs)).toEqual(['1']);
    expect(await allocated(world, documents[0]?.id)).toEqual([1n]);
    expect(await tracking.getCounter(TENANT, 'invoice')).toBe(2n);
    expect((await tracking.getState(TENANT, 'orders', 'PO-1'))?.value).toBe('1');
  });

  it('REQ-SCR-006 AC6 a document sees the counters and state of the documents before it', async () => {
    const world = await bodyWorld(
      `const seen = ctx.state.get<number>('ns', 'seen') ?? 0;
       if (po === 'PO-3') ctx.state.delete('ns', 'seen'); else ctx.state.set('ns', 'seen', seen + 1);
       return order(ctx.counters.next('invoice') + '/' + seen);`,
    );
    const { file, outputs } = await translate(world, orders('1', '2', '3', '4'));
    expect(file.status).toBe('ok');
    expect(await numbersOf(world, outputs)).toEqual(['1/0', '2/1', '3/2', '4/0']);
    const { tracking } = world.adapters;
    expect(await tracking.getCounter(TENANT, 'invoice')).toBe(4n);
    expect((await tracking.getState(TENANT, 'ns', 'seen'))?.value).toBe(1);
  });

  it('REQ-ENG-005 Q-261 AC6a two files that compete for a counter store the numbers they were allocated', async () => {
    const world = await bodyWorld(COUNT);
    const [a, b] = [await receive(world, orders('1')), await receive(world, orders('2'))];
    const { tracking } = world.adapters;
    const read = tracking.getCounter.bind(tracking);
    vi.spyOn(tracking, 'getCounter').mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      // B runs to its end between A's read of the counter and A's commit.
      expect(await runJob(world, b.id)).toEqual([]);
      return value;
    });
    // Q-273: A's lost counter commit sends its job again without failing the message.
    expect(await runJob(world, a.id)).toEqual([]);
    expect((await tracking.getArtifact(TENANT, a.id))?.status).toBe('queued');
    expect(await runJob(world, a.id)).toEqual([]);
    for (const [id, number] of [
      [a.id, 2n],
      [b.id, 1n],
    ] as const) {
      const { documents, outputs } = await readJob(world, id);
      expect(await numbersOf(world, outputs)).toEqual([String(number)]);
      expect(await allocated(world, documents[0]?.id)).toEqual([number]);
    }
  });

  it('REQ-ENG-008 REQ-SCR-007 Q-273 AC6 AC7 two chunk jobs of one file share a counter, and the loser is re-sent until it wins', async () => {
    const world = await bodyWorld(COUNT);
    const one = interchange([ordersMessage('1')]);
    const two = interchange([ordersMessage('2')]).replaceAll('IC1', 'IC2');
    const file = await receive(world, one + two);
    const chunks: JobChunk[] = [
      { index: 0, offset: 0, length: one.length },
      { index: 1, offset: one.length, length: two.length },
    ];
    const ids = chunks.map((c) => childId(file.id, 'received', c.index));
    const { tracking, queue } = world.adapters;
    await tracking.writeChildren(
      TENANT,
      file.id,
      chunks.map(({ offset, length }, i) => ({
        id: ids[i] as string,
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: RUN,
        blob: { key: file.blob?.key as string, offset, length },
      })),
    );
    const [winner, loser] = ids as [string, string];
    // The loser's document loses its counter commit on each of its first 6 tries.
    const lost = loseSideEffectCommits(world, (id) => id === childId(loser, 'parsed', 0), 6);
    const complete = vi.spyOn(tracking, 'completeStage');
    const send = vi.spyOn(queue, 'send');
    await queue.send(
      'process',
      chunks.map((chunk, i) => jobFor(ids[i] as string, { chunk })),
    );
    const handler = createQueueHandler(
      'process',
      [createProcessStage([createTranslateStep()])],
      world.deps,
    );
    await drain(world, handler, 12);

    expect([...lost.values()]).toEqual([6]);
    for (const id of [winner, loser]) {
      expect(await tracking.getArtifact(TENANT, id)).toMatchObject({ status: 'ok' });
    }
    const runs = await Promise.all(ids.map((id) => readJob(world, id)));
    const numbers = (await Promise.all(runs.map((r) => numbersOf(world, r.outputs)))).flat();
    const allocations = await Promise.all(runs.map((r) => allocated(world, r.documents[0]?.id)));
    expect(runs.map((r) => r.documents.map((d) => d.status))).toEqual([['ok'], ['ok']]);
    // Each value once, no gap: the winner took 1, the loser 2 after its re-sends.
    expect(allocations).toEqual([[1n], [2n]]);
    expect(numbers).toEqual(['1', '2']);
    expect(await tracking.getCounter(TENANT, 'invoice')).toBe(2n);
    // The loser was never put in error, and each re-send went out as AC7 says.
    const settled = complete.mock.calls.filter(([, id]) => id === loser).map(([, , r]) => r);
    expect(settled.map((r) => r.status)).toEqual(['ok']);
    expect((await events(world, loser)).filter((e) => e.level === 'error')).toEqual([]);
    const resends = send.mock.calls.filter(([, jobs]) =>
      jobs.map(asDocumentJob).some((j) => j.artifactId === loser && j.attempt > 0),
    );
    expect(resends).toEqual(
      [1, 2, 3, 4, 5, 6].map((attempt) => [
        'process',
        [
          expect.objectContaining({
            artifactId: loser,
            stage: 'received',
            chunk: chunks[1],
            attempt,
          }),
        ],
        { delaySeconds: counterConflictDelay(loser, attempt) },
      ]),
    );
  }, 60_000);

  it.each(COMMIT_STEPS.filter((s) => s !== 'queue.send'))(
    'REQ-ENG-005 Q-261 AC6a a crash after %s and a re-run keep number and allocation the same',
    async (step) => {
      const world = await bodyWorld(COUNT);
      const { id } = await receive(world, orders('1', '2'));
      await runJob(world, id, { deps: crashAfter(world, step).deps });
      const other = await receive(world, orders('9'));
      expect(await runJob(world, other.id)).toEqual([]);
      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      await sweepExpiredLeases(world);
      expect(await runJob(world, id)).toEqual([]);
      const { file, documents, outputs } = await readJob(world, id);
      expect(file.status).toBe('ok');
      const numbers = await numbersOf(world, outputs);
      const allocations = await Promise.all(documents.map((d) => allocated(world, d.id)));
      expect(numbers).toEqual(allocations.flat().map(String));
      expect(new Set(numbers).size).toBe(2);
    },
  );

  // WP-202b: the sandbox stops the run at the 101st item, so the error is the run's own (no
  // `items` in the details); the engine's chain-wide check is in chaining.test.ts.
  it.each([
    ['150 state writes', `for (let i = 0; i < 150; i++) ctx.state.set('ns', 'k' + i, i);`],
    ['100 counter calls', `for (let i = 0; i < 99; i++) ctx.counters.next('invoice');`],
  ])(
    'REQ-ENG-005 REQ-SCR-003 Q-271 AC5 %s fail only their document, with MAPPING_LIMIT',
    async (_what, many) => {
      const world = await bodyWorld(
        `const n = ctx.counters.next('invoice');
         ctx.state.set('ns', 'last', po);
         if (po === 'PO-2') { ctx.state.delete('ns', 'last'); ${many} }
         return order(n);`,
      );
      const { failed, file, documents, outputs } = await translate(world, orders('1', '2', '3'));
      expect(failed).toEqual([]);
      expect(file.status).toBe('ok');
      expect(documents).toMatchObject([
        { status: 'ok' },
        {
          status: 'error',
          mappingVersionId: 'm1-v3',
          error: {
            code: 'MAPPING_LIMIT',
            message:
              "The mapping's counters and state writes need more than 100 items; one document can commit 100",
            details: MAPPING,
          },
        },
        { status: 'ok' },
      ]);
      // The refused document leaves no output record, number or state behind.
      expect(outputs.map((o) => o.length)).toEqual([1, 0, 1]);
      expect(await numbersOf(world, outputs)).toEqual(['1', '2']);
      const index = readCdxIndex(await object(world, documents[0]?.tree?.key));
      // Each tree and output is followed by the `output` record that names its grammar (WP-324).
      const named = (kind: string) => [kind, 'output'];
      expect(index.map((r) => r.kind)).toEqual(
        [named('tree'), named('output'), named('tree'), named('tree'), named('output')].flat(),
      );
      const { tracking } = world.adapters;
      expect(await allocated(world, documents[1]?.id)).toEqual([]);
      expect(await tracking.getCounter(TENANT, 'invoice')).toBe(2n);
      expect(await tracking.getState(TENANT, 'ns', 'k0')).toBeNull();
      expect((await tracking.getState(TENANT, 'ns', 'last'))?.value).toBe('PO-3');
    },
  );

  it('REQ-ENG-005 Q-271 AC5 a document with exactly 100 side-effect items is committed', async () => {
    // One item for the counter, 49 allocations and 50 state keys. Writes to one key count once.
    const world = await bodyWorld(
      `for (let i = 0; i < 49; i++) ctx.counters.next('invoice');
       for (let i = 0; i < 150; i++) ctx.state.set('ns', 'k' + (i % 50), i);
       return order(po);`,
    );
    const { documents } = await translate(world, orders('1'));
    expect(documents[0]?.status).toBe('ok');
    const { tracking } = world.adapters;
    expect(await tracking.getCounter(TENANT, 'invoice')).toBe(49n);
    expect((await tracking.getState(TENANT, 'ns', 'k49'))?.value).toBe(149);
  });

  it.each([
    { ac: 'AC2', step: 'blobs.put', documents: 0, outputs: [] },
    { ac: 'AC3', step: 'tracking.writeChildGroups', documents: 2, outputs: [1, 2] },
  ] as const)(
    'REQ-ENG-005 REQ-ENG-007 Q-272 $ac after a crash at $step, a re-run with other chunk bytes ends in PAYLOAD_MISMATCH',
    async ({ step, documents: count, outputs: perDocument }) => {
      // Each run sees one more entry per document, so the re-run has more outputs.
      const world = await bodyWorld(
        `const seen = [...(ctx.state.get<string[]>('ns', 'seen') ?? []), po];
         ctx.state.set('ns', 'seen', seen);
         return seen.map((s) => order(s));`,
      );
      const { id } = await receive(world, orders('1', '2'));
      await runJob(world, id, { deps: crashAfter(world, step).deps });
      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      await sweepExpiredLeases(world);
      // The re-run's first receive settles the file: the code is not retryable.
      expect(await runJob(world, id)).toEqual([]);

      const { file, documents, outputs } = await readJob(world, id);
      expect(file).toMatchObject({
        status: 'error',
        error: { code: 'PAYLOAD_MISMATCH', details: { artifactId: id } },
      });
      // Only the first run's children exist, and every one of them reads.
      expect(documents).toHaveLength(count);
      expect(outputs.map((o) => o.length)).toEqual(perDocument);
      const reads = await Promise.allSettled(
        [...documents, ...outputs.flat()].map((a) => treeOf(world, a)),
      );
      expect(reads.filter((r) => r.status === 'rejected')).toEqual([]);
      // The first run's state writes stay; the re-run's are applied again on top (Q-257).
      const state = await world.adapters.tracking.getState(TENANT, 'ns', 'seen');
      expect(state?.value).toEqual(['PO-1', 'PO-2', 'PO-1', 'PO-2']);
    },
  );
});

describe('sessions and store reads', () => {
  it('REQ-SCR-002 AC7 one session serves every document of the job and is closed', async () => {
    const world = await bodyWorld('');
    const { runtime, sessions } = stubRuntime(() => ({}));
    const deps = withScripts(world, runtime);
    await translate(world, orders('1', '2', '3'), { deps });
    expect(sessions).toEqual({ opened: 1, closed: 1 });
  });

  it('REQ-SCR-002 AC7 the session is closed when the job fails', async () => {
    const world = await bodyWorld('');
    const { runtime, sessions } = stubRuntime(() => ({ outputs: [jsonOrder('1')] }));
    // The writer refuses the output, which fails the whole job.
    const append = vi.spyOn(CdxWriter.prototype, 'append');
    // The first document's tree and the record that names its grammar.
    append
      .mockImplementationOnce(() => 0)
      .mockImplementationOnce(() => 1)
      .mockImplementationOnce(() => {
        throw new Error('full');
      });
    const { failed } = await translate(world, orders('1', '2'), {
      deps: withScripts(world, runtime),
    });
    append.mockRestore();
    expect(failed).toEqual(['m1']);
    expect(sessions).toEqual({ opened: 1, closed: 1 });
  });

  it('REQ-SCR-002 a session that cannot close is logged and does not fail the job', async () => {
    const world = await bodyWorld('');
    const { runtime } = stubRuntime(() => ({}));
    const open = runtime.open.bind(runtime);
    runtime.open = async (limits) => ({
      ...(await open(limits)),
      close: () => Promise.reject(new Error('stuck')),
    });
    const { file } = await translate(world, orders('1'), { deps: withScripts(world, runtime) });
    expect(file.status).toBe('ok');
    expect(world.lines.map((l) => l.message)).toContain('process.close_failed');
  });

  describe('Q-248 AC8 a store read that hangs', () => {
    const hanging = async () => {
      const world = await bodyWorld(
        `if (po === 'PO-1') ctx.state.get('slow', 'k');\n return order(po);`,
      );
      const { tracking } = world.adapters;
      const state = vi.spyOn(tracking, 'getState').mockImplementation(() => new Promise(() => {}));
      const { id } = await receive(world, orders('1', '2'));
      return { world, id, state };
    };
    const slow = { readTimeoutMillis: 100 };

    it('fails its document with INTERNAL on the last attempt, and the next document still runs', async () => {
      const { world, id } = await hanging();
      expect(await runJob(world, id, { ...slow, receiveCount: ATTEMPT_LIMIT })).toEqual([]);
      const { file, documents, outputs } = await readJob(world, id);
      expect(file.status).toBe('ok');
      expect(documents).toMatchObject([
        { status: 'error', error: { code: 'INTERNAL', details: MAPPING } },
        { status: 'ok' },
      ]);
      expect(outputs.map((o) => o.length)).toEqual([0, 1]);
    });

    it('is retried before that, and stores nothing until the retry', async () => {
      const { world, id, state } = await hanging();
      expect(await runJob(world, id, slow)).toEqual(['m1']);
      expect(await readJob(world, id)).toMatchObject({ file: { status: 'queued' }, documents: [] });
      // The document after the failed one ran too.
      expect(world.metrics.filter((m) => 'MappingDurationMs' in m)).toHaveLength(2);
      state.mockRestore();
      expect(await runJob(world, id, { ...slow, receiveCount: 2 })).toEqual([]);
      const { documents } = await readJob(world, id);
      expect(documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    });
  });
});

it('REQ-PRT-002 AC9 a file without partners is translated with empty partner details', async () => {
  const mapping = await bundle(
    mappingSource(`ctx.setBusinessRef('[' + ctx.partners.from.code + ']'); return order(po);`),
  );
  const world = await translateWorld(mapping, {
    legs: [leg({ unknownPartnerPolicy: 'accept' })],
    partners: PARTNERS.filter((p) => p.id !== BUYER),
  });
  const { outputs } = await translate(world, orders('1'));
  expect(outputs[0]?.[0]?.businessRef).toBe('[]');
  expect(outputs[0]?.[0]).not.toHaveProperty('toPartnerId');
});
