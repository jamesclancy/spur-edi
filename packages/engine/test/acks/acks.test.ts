import { childId } from '@spur/domain';
import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  createEnvelopeStep,
  createProcessStage,
  createQueueHandler,
  createTranslateStep,
} from '../../src/index.ts';
import { deliverJobs, OUT_CHANNEL, outLeg, processJob } from '../envelope/support.ts';
import { events, jobFor, received, TENANT, type World } from '../framework/support.ts';
import {
  artifact,
  BUYER,
  documentsOf,
  grammarRow,
  interchange,
  ordersMessage,
  PARTNERS,
  receive,
  SUPPLIER,
  X12_SET,
  X12_WHOLE,
} from '../parse/support.ts';
import {
  ACK_997,
  ACK_999,
  ACK_LEG,
  acknowledge,
  ackWorld,
  demoSet,
  readAcks,
  segments,
  x12File,
} from './support.ts';

const always997 = { kind: 'x12-997', when: 'always' } as const;
const BAD_SET = demoSet('0002', ['ZHD*PO-2*20261221', 'ZLN*1X*SKU:A*3', 'ZTT*1']);
const NO_TOTAL = demoSet('0003', ['ZHD*PO-3*20261221', 'ZLN*1*SKU:A*3']);
const badOrders = (ref: string) => ordersMessage(ref).replace("QTY+21:1'", "QTY+21:ABC'");

const warnings = async (world: World, id: string) =>
  (await events(world, id)).filter((e) => e.level === 'warn');
const notSent = (type: string) =>
  expect.objectContaining({
    code: 'ACK_NOT_SENT',
    message: expect.stringContaining(type),
    data: { messageType: type },
  });

/** 501 sets, one more than a chunk holds; `other` replaces some by index. */
const manySets = (other: Record<number, string> = {}): string[] =>
  Array.from({ length: 501 }, (_, i) => other[i] ?? demoSet(String(i + 1).padStart(4, '0')));

/** Runs the job of a file that is cut in two, then the job of each chunk. */
async function runChunks(world: World, input: string): Promise<{ id: string; chunks: Artifact[] }> {
  const { id } = await receive(world, input);
  await processJob(world, id);
  const stage = createProcessStage([createTranslateStep(), createEnvelopeStep()]);
  const handler = createQueueHandler('process', [stage], world.deps);
  const ids = [0, 1].map((index) => childId(id, 'received', index));
  for (const chunk of ids) expect(await handler([received(jobFor(chunk))])).toEqual([]);
  return { id, chunks: await Promise.all(ids.map((chunk) => artifact(world, chunk))) };
}

/** Makes the inbound leg read a file with a grammar of the whole interchange. */
async function readWhole(world: World): Promise<void> {
  const config = await world.adapters.configSnapshots.current(TENANT);
  await world.adapters.configSnapshots.publish(TENANT, {
    ...config,
    grammars: [...config.grammars, grammarRow(X12_WHOLE)],
    routes: config.routes.map((r) => ({
      ...r,
      inbound: r.inbound.map((l) => ({ ...l, messageType: 'ZZ_DEMO_ORDER' })),
    })),
  });
}

describe('WP-308 X12 acknowledgements', () => {
  it('AC1 REQ-ACK-001 REQ-ACK-002 sends one accepted 997 per functional group through the configured leg', async () => {
    const decoy = outLeg({ id: '01900000-0000-7000-8000-0000000000f2', channelId: BUYER });
    const world = await ackWorld(
      { ...always997, outboundLegId: ACK_LEG.id },
      { legs: [decoy, ACK_LEG] },
    );
    const acks = await acknowledge(
      world,
      x12File([[demoSet('0001'), demoSet('0002')], [demoSet('0003')]]),
    );
    expect(acks.contents.map(segments)).toEqual([
      ['ZGR*ZZ*11', 'ZSR*ZZ1*0001', 'ZSS*A', 'ZSR*ZZ1*0002', 'ZSS*A', 'ZGS*A*2*2*2'],
      ['ZGR*ZZ*12', 'ZSR*ZZ1*0003', 'ZSS*A', 'ZGS*A*1*1*1'],
    ]);
    expect(acks.contents[0]).toMatch(/~GS\*FA\*.*~ST\*997\*0001~/);
    expect(acks.files.map((f) => f.controlRef)).toEqual(['000000001', '000000002']);
    for (const file of acks.files) {
      expect(file).toMatchObject({
        channelId: OUT_CHANNEL,
        stage: 'enveloped',
        messageType: '997',
        fromPartnerId: SUPPLIER,
        toPartnerId: BUYER,
        parentIds: [acks.id],
      });
    }
    expect(acks.documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    expect((await deliverJobs(world)).map((j) => j.artifactId)).toEqual(
      acks.files.map((f) => f.id),
    );
  });

  it('REQ-ACK-002 uses the reply leg when the settings name none', async () => {
    const other = outLeg({ messageType: 'OTHER', channelId: SUPPLIER });
    const reply = outLeg({ id: 'reply', toPartnerId: BUYER, seq: 2 });
    const world = await ackWorld(always997, { legs: [other, reply] });
    const { files } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(files.map((f) => f.channelId)).toEqual([OUT_CHANNEL]);
  });

  it('REQ-ACK-002 a leg that is gone puts the acknowledgement in error, not the inbound file', async () => {
    const world = await ackWorld({ ...always997, outboundLegId: BUYER });
    const { file, documents, files } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(file.status).toBe('ok');
    expect(files).toEqual([]);
    expect(documents[0]).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
  });

  it('AC2 REQ-ACK-001 a 999 rejects the invalid set with segment position and element, and accepts the others', async () => {
    const world = await ackWorld({ kind: 'x12-999', when: 'always' });
    const { contents } = await acknowledge(
      world,
      x12File([[demoSet('0001'), BAD_SET, NO_TOTAL, demoSet('0004')]]),
    );
    expect(segments(contents[0])).toEqual([
      'ZGR*ZZ*11*005010',
      'ZSR*ZZ1*0001',
      'ZSS*A',
      'ZSR*ZZ1*0002',
      'ZSN*ZLN*3**8',
      'ZEN*1**6',
      'ZSS*R*5',
      'ZSR*ZZ1*0003',
      'ZSN*ZTT*4**3',
      'ZSS*R*5',
      'ZSR*ZZ1*0004',
      'ZSS*A',
      'ZGS*P*4*4*2',
    ]);
  });

  it('AC2 REQ-ACK-001 names the component of a composite and a wrong set trailer', async () => {
    const world = await ackWorld({ kind: 'x12-999', when: 'always' });
    const long = demoSet('0001', ['ZHD*PO-1*20261221', 'ZLN*1*LONGER:A*3', 'ZTT*1']);
    const count = demoSet('0002').replace('SE*5', 'SE*9');
    const { contents } = await acknowledge(world, x12File([[long, count]]));
    expect(segments(contents[0]).slice(1)).toEqual([
      'ZSR*ZZ1*0001',
      'ZSN*ZLN*3**8',
      'ZEN*2:1**5',
      'ZSS*R*5',
      'ZSR*ZZ1*0002',
      'ZSS*R*4',
      'ZGS*R*2*2*0',
    ]);
  });

  it('REQ-ACK-001 rejects every group of a file whose envelope is broken', async () => {
    const world = await ackWorld({ ...always997, ta1: true });
    const { file, contents } = await acknowledge(world, x12File([[demoSet('0001')]], '000000008'));
    expect(file.status).toBe('error');
    expect(contents.map(segments)).toEqual([
      ['TA1*000000007*261221*0930*R*001'],
      ['ZGR*ZZ*11', 'ZGS*R*1*1*0'],
    ]);
  });

  it('REQ-ACK-001 rejects all sets when the grammar reads the file as one document', async () => {
    const world = await ackWorld(always997);
    await readWhole(world);
    const { contents } = await acknowledge(world, x12File([[demoSet('0001'), BAD_SET]]));
    expect(segments(contents[0])).toEqual([
      'ZGR*ZZ*11',
      'ZSR*ZZ1*0001',
      'ZSS*R',
      'ZSR*ZZ1*0002',
      'ZSN*ZLN*3**8',
      'ZEN*1**6',
      'ZSS*R*5',
      'ZGS*R*2*2*0',
    ]);
  });

  it('AC3 REQ-ACK-002 on-error sends nothing for a clean file and one for a file with errors; never sends none', async () => {
    const clean = x12File([[demoSet('0001')]]);
    const wrong = x12File([[demoSet('0001'), BAD_SET]]);
    const onError = await ackWorld({ kind: 'x12-997', when: 'on-error', ta1: true });
    expect((await acknowledge(onError, clean)).documents).toEqual([]);
    const sent = await acknowledge(onError, wrong);
    expect(sent.contents.map((c) => segments(c).at(-1))).toEqual(['ZGS*P*2*2*1']);
    for (const settings of [{ kind: 'x12-997', when: 'never', ta1: true } as const, undefined]) {
      expect((await acknowledge(await ackWorld(settings), wrong)).documents).toEqual([]);
    }
  });

  it.each(['997', '999'] as const)(
    'AC7 REQ-ACK-001 a %s answers a group with warnings only as accepted with errors, also on-error',
    async (type) => {
      const strictness = { ...X12_SET.syntax?.strictness, length: 'warn' as const };
      const lenient = { ...X12_SET, syntax: { ...X12_SET.syntax, strictness } };
      const long = demoSet('0002', ['ZHD*PO-2*20261221', 'ZLN*1*LONGER:A*3', 'ZTT*1']);
      for (const when of ['always', 'on-error'] as const) {
        const world = await ackWorld(
          { kind: `x12-${type}`, when },
          {
            grammars: [lenient, ACK_997, ACK_999].map((g) => grammarRow(g, TENANT)),
          },
        );
        const { file, contents } = await acknowledge(world, x12File([[demoSet('0001'), long]]));
        expect(file.status).toBe('ok');
        expect(contents).toHaveLength(1);
        expect(segments(contents[0])).toEqual([
          type === '997' ? 'ZGR*ZZ*11' : 'ZGR*ZZ*11*005010',
          'ZSR*ZZ1*0001',
          'ZSS*A',
          'ZSR*ZZ1*0002',
          'ZSN*ZLN*3**8',
          type === '997' ? 'ZEN*2**5' : 'ZEN*2:1**5',
          'ZSS*E*5',
          'ZGS*E*2*2*2',
        ]);
      }
    },
  );

  it('AC5 REQ-ACK-001 sends a TA1 per interchange only when requested', async () => {
    const input = x12File([[demoSet('0001')], [demoSet('0002')]]);
    const asked = await acknowledge(await ackWorld({ ...always997, ta1: true }), input);
    expect(asked.documents.map((d) => d.messageType)).toEqual(['TA1', '997', '997']);
    expect(asked.contents[0]).toMatch(
      /^ISA\*.{101}~TA1\*000000007\*261221\*0930\*A\*000~IEA\*0\*000000001~$/,
    );
    const plain = await acknowledge(await ackWorld(always997), input);
    expect(plain.documents.map((d) => d.messageType)).toEqual(['997', '997']);
  });

  it.each(['997', '999'] as const)(
    'AC6 Q-258 without a tenant %s grammar sends nothing and warns on the inbound file',
    async (type) => {
      const world = await ackWorld({ kind: `x12-${type}`, when: 'always', ta1: true }, {}, []);
      const { id, file, documents } = await acknowledge(
        world,
        x12File([[demoSet('0001')], [demoSet('0002')]]),
      );
      expect(file.status).toBe('ok');
      expect(documents).toEqual([]);
      expect(await warnings(world, id)).toEqual([notSent(type)]);
    },
  );

  it('REQ-ACK-001 a grammar that cannot carry the records is GRAMMAR_INVALID', async () => {
    const flat = {
      ...ACK_997,
      structure: (ACK_997.structure ?? []).filter((n) => n.group === undefined),
    };
    const world = await ackWorld(always997, {}, [flat]);
    const { file, documents } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(file.status).toBe('ok');
    expect(documents[0]).toMatchObject({ status: 'error', error: { code: 'GRAMMAR_INVALID' } });
  });

  it('REQ-ACK-001 never acknowledges an acknowledgement', async () => {
    const world = await ackWorld({ ...always997, ta1: true });
    const input = x12File([[demoSet('0001')]]).replace('GS*ZZ*', 'GS*FA*');
    expect((await acknowledge(world, input)).documents).toEqual([]);
  });
});

describe('WP-308 CONTRL until WP-308a', () => {
  it.each(['message', 'interchange'] as const)(
    'REQ-ACK-001 sends no CONTRL at %s level and says so on the inbound file',
    async (level) => {
      const world = await ackWorld({ kind: 'edifact-contrl', level, when: 'always' });
      const { id, file, documents } = await acknowledge(
        world,
        interchange([ordersMessage('1'), ordersMessage('2')]),
      );
      expect(file.status).toBe('ok');
      expect(documents).toEqual([]);
      expect(await warnings(world, id)).toEqual([notSent('CONTRL')]);
    },
  );

  it('REQ-ACK-002 warns only when a CONTRL is due', async () => {
    const good = interchange([ordersMessage('1')]);
    const bad = interchange([badOrders('1')]);
    const warned = async (when: 'on-error' | 'never', input: string) => {
      const world = await ackWorld({ kind: 'edifact-contrl', level: 'message', when });
      const { id } = await acknowledge(world, input);
      return (await warnings(world, id)).length;
    };
    expect(await warned('on-error', good)).toBe(0);
    expect(await warned('on-error', bad)).toBe(1);
    expect(await warned('never', bad)).toBe(0);
  });
});

describe('WP-308 re-runs and chunks', () => {
  it('AC8 REQ-ENG-004 running the process job again makes no second acknowledgement', async () => {
    const world = await ackWorld({ ...always997, ta1: true });
    const first = await acknowledge(world, x12File([[demoSet('0001')]]));
    const { tracking } = world.adapters;
    // As an operator reprocess of the same artifact, or a sweep after a crash before the flip.
    const crashed = await receive(world, x12File([[demoSet('0001')]]));
    const flip = tracking.completeStage.bind(tracking);
    let dead = true;
    tracking.completeStage = async (tenant, id, result) => {
      if (dead && id === crashed.id) throw new Error('crash before the flip');
      return flip(tenant, id, result);
    };
    await processJob(world, crashed.id);
    dead = false;
    const before = await readAcks(world, crashed.id);
    world.adapters.clock.advanceSeconds(301);
    await processJob(world, crashed.id);
    const after = await readAcks(world, crashed.id);
    expect(after.file.status).toBe('ok');
    expect(after.files.map((f) => f.id)).toEqual(before.files.map((f) => f.id));
    expect(after.contents).toEqual(before.contents);
    expect(after.files).toHaveLength(2);
    await processJob(world, first.id);
    expect((await readAcks(world, first.id)).files.map((f) => f.id)).toEqual(
      first.files.map((f) => f.id),
    );
  });

  it('AC4 REQ-ENG-008 REQ-ACK-001 one chunk job acknowledges a group that spans chunks, with every result', async () => {
    const world = await ackWorld(always997);
    const { id, chunks } = await runChunks(world, x12File([manySets({ 1: BAD_SET })]));
    const { contents, documents } = await readAcks(world, id);
    expect(documents).toHaveLength(1);
    const found = segments(contents[0]);
    expect(found.filter((s) => s === 'ZSS*R*5')).toHaveLength(1);
    expect(found.at(-1)).toBe('ZGS*P*501*501*500');
    expect(chunks.map((c) => c.status)).toEqual(['ok', 'ok']);
  }, 60_000);

  it('AC4 REQ-ENG-008 REQ-ACK-001 a set another chunk cannot read is rejected, and this chunk stays as it is', async () => {
    const input = x12File([manySets({ 1: demoSet('0002').replace('ST*ZZ1', 'ST*ZZ9') })]);
    const outcome = async (settings: typeof always997 | undefined) => {
      const world = await ackWorld(settings);
      const { id, chunks } = await runChunks(world, input);
      const documents = await Promise.all(chunks.map((c) => documentsOf(world, c.id)));
      const state = chunks.map(({ status, error }, i) => ({
        status,
        code: error?.code,
        documents: documents[i]?.map((d) => [d.controlRef, d.status]),
      }));
      return { state, acks: await readAcks(world, id) };
    };
    const plain = await outcome(undefined);
    expect(plain.state).toMatchObject([
      { status: 'error', code: 'CONFIG_INVALID', documents: [] },
      { status: 'ok', documents: [['0501', expect.any(String)]] },
    ]);
    const { state, acks } = await outcome(always997);
    expect(state).toEqual(plain.state);
    expect(acks.contents).toHaveLength(1);
    const found = segments(acks.contents[0]);
    expect(found.slice(1, 7)).toEqual([
      'ZSR*ZZ1*0001',
      'ZSS*A',
      'ZSR*ZZ9*0002',
      'ZSS*R',
      'ZSR*ZZ1*0003',
      'ZSS*A',
    ]);
    expect(found.at(-1)).toBe('ZGS*P*501*501*500');
  }, 60_000);

  it('AC4 REQ-ACK-001 parses again only the sets of the group it answers', async () => {
    const world = await ackWorld(always997);
    // Group 11 ends in chunk 0; group 12 spans both. An unreadable set in group 11 is not in its 997.
    const sets = manySets({ 1: demoSet('0002').replace('ST*ZZ1', 'ST*ZZ9') });
    const input = x12File([sets.slice(0, 100), sets.slice(100)]);
    const { id } = await runChunks(world, input);
    const { contents } = await readAcks(world, id);
    expect(contents.map((c) => segments(c).at(-1))).toEqual(['ZGS*A*401*401*401']);
  }, 60_000);

  it.each(['warn', 'error'] as const)(
    'REQ-ENV-004 AC1 under policy %s, sets read again for an acknowledgement are recorded once and are no repeats',
    async (duplicateControlNumberPolicy) => {
      const attributes = { acknowledgement: always997, duplicateControlNumberPolicy };
      const world = await ackWorld(undefined, {
        partners: PARTNERS.map((p) => (p.id === BUYER ? { ...p, attributes } : p)),
      });
      const { tracking } = world.adapters;
      const record = tracking.recordControlNumber.bind(tracking);
      const messages: string[] = [];
      tracking.recordControlNumber = (tenant, entry) => {
        if (entry.level === 'message') messages.push(entry.value);
        return record(tenant, entry);
      };
      const { id, chunks } = await runChunks(world, x12File([manySets()]));
      // The second chunk's job read all 501 sets for the 997.
      const { contents } = await readAcks(world, id);
      expect(contents.map((c) => segments(c).at(-1))).toEqual(['ZGS*A*501*501*501']);
      expect(messages).toHaveLength(501);
      expect(new Set(messages).size).toBe(501);
      expect(chunks.map((c) => c.status)).toEqual(['ok', 'ok']);
      for (const owner of [id, ...chunks.map((c) => c.id)]) {
        const codes = (await events(world, owner)).map((e) => e.code);
        expect(codes).not.toContain('DUPLICATE_CONTROL_NUMBER');
      }
    },
    60_000,
  );

  it('REQ-ACK-001 Q-265 answers a chunked file that its grammar reads as one document', async () => {
    const world = await ackWorld(always997);
    await readWhole(world);
    const { id } = await runChunks(world, x12File([manySets()]));
    const { contents } = await readAcks(world, id);
    expect(contents.map((c) => segments(c).at(-1))).toEqual(['ZGS*A*501*501*501']);
  }, 60_000);

  it('AC6 Q-258 without a tenant grammar the warning of a chunked file is on the file, not on a chunk', async () => {
    const world = await ackWorld(always997, {}, []);
    const { id, chunks } = await runChunks(world, x12File([manySets()]));
    expect((await readAcks(world, id)).documents).toEqual([]);
    expect(await warnings(world, id)).toEqual([notSent('997')]);
    for (const chunk of chunks) expect(await warnings(world, chunk.id)).toEqual([]);
  }, 60_000);
});
