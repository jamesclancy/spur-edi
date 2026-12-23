import { childId } from '@spur/domain';
import { parseEdifactInterchange, treeEquals } from '@spur/edi-core';
import { describe, expect, it } from 'vitest';
import {
  createEnvelopeStep,
  createProcessStage,
  createQueueHandler,
  createTranslateStep,
} from '../../src/index.ts';
import { deliverJobs, OUT_CHANNEL, outLeg, processJob } from '../envelope/support.ts';
import { events, jobFor, received, TENANT } from '../framework/support.ts';
import {
  BUYER,
  bytesOf,
  compiled,
  documentsOf,
  grammarRow,
  interchange,
  ordersMessage,
  receive,
  SUPPLIER,
  X12_WHOLE,
} from '../parse/support.ts';
import {
  ACK_997,
  ACK_LEG,
  acknowledge,
  ackWorld,
  CONTRL,
  demoSet,
  readAcks,
  segments,
  x12File,
} from './support.ts';

const always997 = { kind: 'x12-997', when: 'always' } as const;
const BAD_SET = demoSet('0002', ['ZHD*PO-2*20261221', 'ZLN*1X*SKU:A*3', 'ZTT*1']);
const NO_TOTAL = demoSet('0003', ['ZHD*PO-3*20261221', 'ZLN*1*SKU:A*3']);
const badOrders = (ref: string) => ordersMessage(ref).replace("QTY+21:1'", "QTY+21:ABC'");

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
    const config = await world.adapters.configSnapshots.current(TENANT);
    await world.adapters.configSnapshots.publish(TENANT, {
      ...config,
      grammars: [...config.grammars, grammarRow(X12_WHOLE)],
      routes: config.routes.map((r) => ({
        ...r,
        inbound: r.inbound.map((l) => ({ ...l, messageType: 'ZZ_DEMO_ORDER' })),
      })),
    });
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
      const warnings = (await events(world, id)).filter((e) => e.level === 'warn');
      expect(warnings).toEqual([
        expect.objectContaining({
          code: 'ACK_NOT_SENT',
          message: expect.stringContaining(type),
          data: { messageType: type },
        }),
      ]);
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

describe('WP-308 CONTRL', () => {
  const contrl = (level: 'message' | 'interchange', when: 'always' | 'on-error' = 'always') =>
    ackWorld({ kind: 'edifact-contrl', level, when });
  const UCI = 'UCI+IC1+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+7';

  it('AC4 AC7 REQ-ACK-001 Q-258 at message level names each status and error location, and round-trips', async () => {
    const { contents, trees, files } = await acknowledge(
      await contrl('message'),
      interchange([ordersMessage('1'), badOrders('2')]),
    );
    expect(segments(contents[0])).toEqual([
      UCI,
      'UCM+1+ORDERS:D:96A:UN+7',
      'UCM+2+ORDERS:D:96A:UN+4',
      'UCS+7',
      'UCD+37+2:2',
    ]);
    expect(contents[0]).toContain("UNH+1+CONTRL:D:3:UN'");
    expect(files[0]).toMatchObject({ messageType: 'CONTRL', toPartnerId: BUYER });
    const parsed = parseEdifactInterchange(bytesOf(contents[0] ?? ''), compiled(CONTRL));
    expect(parsed.issues).toEqual([]);
    const tree = parsed.documents[0]?.tree;
    const body = (n = tree) => ({ rec: '', f: {}, c: n?.c?.slice(1, -1) ?? [] });
    expect(treeEquals(body(), body(trees[0]))).toBe(true);
  });

  it('AC4 REQ-ACK-001 at interchange level gives one status, and lists rejected messages only', async () => {
    const world = await contrl('interchange');
    const clean = await acknowledge(world, interchange([ordersMessage('1'), ordersMessage('2')]));
    expect(clean.contents.map(segments)).toEqual([[UCI]]);
    const mixed = await acknowledge(world, interchange([ordersMessage('1'), badOrders('2')]));
    expect(segments(mixed.contents[0])).toEqual([
      UCI,
      'UCM+2+ORDERS:D:96A:UN+4',
      'UCS+7',
      'UCD+37+2:2',
    ]);
    const broken = interchange([ordersMessage('1')]).replace('UNZ+1', 'UNZ+3');
    const failed = await acknowledge(world, broken);
    expect(segments(failed.contents[0])).toEqual([`${UCI.slice(0, -1)}4+29+UNZ`]);
  });

  it('REQ-ACK-001 a missing segment points after the last one read; groups are reported by UCF', async () => {
    const message = ordersMessage('1').replace("BGM+220+PO-1+9'", '').replace('UNT+9', 'UNT+8');
    const group = `UNG+ORDERS+APPA+APPB+261221:0930+77+UN+D:96A'${message}UNE+1+77'`;
    const { contents } = await acknowledge(await contrl('message'), interchange([group]));
    expect(segments(contents[0])).toEqual([
      UCI,
      'UCF+77+APPA+APPB+7',
      'UCM+1+ORDERS:D:96A:UN+4',
      'UCS+1+13',
    ]);
  });

  it('AC3 REQ-ACK-002 on-error acknowledges only an interchange with errors', async () => {
    const world = await contrl('message', 'on-error');
    expect((await acknowledge(world, interchange([ordersMessage('1')]))).documents).toEqual([]);
    expect((await acknowledge(world, interchange([badOrders('1')]))).documents).toHaveLength(1);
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

  it('REQ-ENG-008 REQ-ACK-001 one chunk job acknowledges a group that spans chunks, with every result', async () => {
    const world = await ackWorld(always997);
    const sets = Array.from({ length: 501 }, (_, i) => demoSet(String(i + 1).padStart(4, '0')));
    sets[1] = BAD_SET;
    const root = await receive(world, x12File([sets]));
    await processJob(world, root.id);
    const stage = createProcessStage([createTranslateStep(), createEnvelopeStep()]);
    const handler = createQueueHandler('process', [stage], world.deps);
    for (const index of [0, 1]) {
      const id = childId(root.id, 'received', index);
      expect(await handler([received(jobFor(id))])).toEqual([]);
    }
    const { contents, documents } = await readAcks(world, root.id);
    expect(documents).toHaveLength(1);
    const found = segments(contents[0]);
    expect(found.filter((s) => s === 'ZSS*R*5')).toHaveLength(1);
    expect(found.at(-1)).toBe('ZGS*P*501*501*500');
    expect((await documentsOf(world, root.id)).filter((c) => c.stage === 'received')).toHaveLength(
      2,
    );
  }, 60_000);
});
