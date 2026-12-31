import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Artifact,
  CompiledTranslationRule,
  NewArtifact,
  ScriptOutputDocument,
} from '@spur/ports';
import { fixturesRoot } from '@spur/test-fixtures';
import { describe, expect, it } from 'vitest';
import {
  ACK_AMBIGUOUS_EVENT_CODE,
  ACK_MATCHED_EVENT_CODE,
  ACK_NOT_TRANSLATED_EVENT_CODE,
  ACK_NOTES_EVENT_CODE,
  ACK_REPLACED_EVENT_CODE,
  ACK_UNMATCHED_EVENT_CODE,
  createAckMatchStep,
  createEnvelopeStep,
  createMetrics,
  createProcessStage,
  createQueueHandler,
  createRunFunctions,
  createTranslateStep,
  sweepOverdueAcks,
} from '../../src/index.ts';
import {
  DEMO_850,
  EDIFACT_SETTINGS,
  edifactOrder,
  outboundWorld,
  profile,
  send,
  X12_SETTINGS,
  x12Order,
} from '../envelope/support.ts';
import { events, jobFor, received, TENANT, type World } from '../framework/support.ts';
import {
  deliveredFiles,
  engine,
  mergeWorld,
  processAll,
  pumpAll,
  receiveRun,
} from '../merge/support.ts';
import {
  BUYER,
  bytesOf,
  documentsOf,
  grammarRow,
  ORDERS,
  receive,
  SUPPLIER,
  X12_SET,
} from '../parse/support.ts';
import { work } from '../runs/support.ts';
import { publish } from '../translate/support.ts';
import { ACK_997, ACK_999, ACK_999_ST03, CONTRL } from './support.ts';

// WP-308b: inbound 997, 999 and CONTRL matched to the files we sent (REQ-ACK-003, CR-034), and the
// overdue sweep (REQ-ACK-004). The acknowledgement grammars are the invented-set ones of WP-308a:
// ZGR group response (AK1), ZSR set response (AK2), ZSS set status (AK5), ZGS group status (AK9).

const HOUR = 3_600_000;

async function matchWorld(
  outputs: ScriptOutputDocument[] = [],
  acks = [ACK_997, ACK_999],
  over: Parameters<typeof outboundWorld>[1] = {},
): Promise<World> {
  return outboundWorld(outputs, {
    ...over,
    grammars: [
      ...[ORDERS, X12_SET, DEMO_850, CONTRL].map((g) => grammarRow(g)),
      ...acks.map((g) => grammarRow(g, TENANT)),
    ],
  });
}

let sequence = 200;

/** An X12 interchange from `sender` (an ISA06 of the test partners) holding one set. */
function x12Interchange(set: string, sender = 'DEMOSENDER'): string {
  const n = ++sequence;
  const isa13 = String(n).padStart(9, '0');
  // The receiver must be a known partner too; the other test partner plays it.
  const receiver = sender === 'DEMOSENDER' ? 'DEMORECEIVER' : 'DEMOSENDER';
  return [
    `ISA*00*          *00*          *ZZ*${sender.padEnd(15)}*ZZ*${receiver.padEnd(15)}*261223*1000*^*00501*${isa13}*0*P*:~`,
    `GS*FA*BUYERAPP*SPURAPP*20261223*1000*${n}*X*005010~`,
    set,
    `GE*1*${n}~IEA*1*${isa13}~`,
  ].join('');
}

/** A 997 or 999 for group `gs06`: each set as [ST02, AK501], then the AK9 elements. */
function x12Ack(
  type: '997' | '999',
  gs06: string,
  sets: [string, string][],
  group: string[],
  sender?: string,
): string {
  const body = [
    type === '999' ? `ZGR*PO*${gs06}*005010` : `ZGR*PO*${gs06}`,
    ...sets.flatMap(([ref, status]) => [`ZSR*850*${ref}`, `ZSS*${status}`]),
    `ZGS*${group.join('*')}`,
  ];
  const set = [`ST*${type}*0001`, ...body, `SE*${body.length + 2}*0001`].map((s) => `${s}~`);
  return x12Interchange(set.join(''), sender);
}

/** A CONTRL interchange from `sender` answering UNB reference `reference`. */
function contrl(reference: string, action: string, messages: string[] = [], sender = 'SPURBUYER') {
  const n = ++sequence;
  const body = [
    `UCI+${reference}+SPUR:ZZ+DEMOBUYER:ZZ+${action}`,
    ...messages.map((m) => `UCM+${m}`),
  ];
  const message = [`UNH+1+CONTRL:2:2:UN`, ...body, `UNT+${body.length + 2}+1`].map((s) => `${s}'`);
  const receiver = sender === 'SPURBUYER' ? 'SPURSUPPLIER' : 'SPURBUYER';
  return `UNB+UNOC:3+${sender}:ZZ+${receiver}:ZZ+261223:1000+R${n}'${message.join('')}UNZ+1+R${n}'`;
}

/** Receives a file and runs its process job with the matching step; returns its one document. */
async function ingest(world: World, text: string): Promise<Artifact> {
  const { id } = await receive(world, bytesOf(text));
  const stage = createProcessStage([
    createAckMatchStep(),
    createTranslateStep(),
    createEnvelopeStep(),
  ]);
  expect(await createQueueHandler('process', [stage], world.deps)([received(jobFor(id))])).toEqual(
    [],
  );
  const [document] = await documentsOf(world, id);
  if (document === undefined) {
    const file = await world.adapters.tracking.getArtifact(TENANT, id);
    throw new Error(`The file has no document: ${JSON.stringify(file?.error)}`);
  }
  return document;
}

/** An outbound file as deliver leaves it (WP-307), with its outbound GS06 item when `gs06` is set. */
async function sentFile(
  world: World,
  over: Partial<NewArtifact> & { gs06?: string } = {},
): Promise<Artifact> {
  const { tracking } = world.adapters;
  const { gs06, ...fields } = over;
  const file = await tracking.createArtifact(TENANT, {
    id: randomUUID(),
    kind: 'file',
    direction: 'out',
    stage: 'sent',
    status: 'ok',
    runId: randomUUID(),
    editype: 'x12',
    toPartnerId: BUYER,
    ...fields,
  });
  if (gs06 !== undefined) {
    await tracking.recordControlNumber(TENANT, {
      partnerId: file.toPartnerId ?? BUYER,
      standard: 'x12',
      level: 'gs',
      direction: 'out',
      value: gs06,
      artifactId: file.id,
    });
  }
  return file;
}

const read = async (world: World, id: string): Promise<Artifact> =>
  (await world.adapters.tracking.getArtifact(TENANT, id)) as Artifact;

const codes = async (world: World, id: string) => (await events(world, id)).map((e) => e.code);

function sweeper(world: World) {
  const lines: string[] = [];
  const metrics = createMetrics((line) => lines.push(line), world.adapters.clock);
  const deps = { tracking: world.adapters.tracking, metrics };
  const overdueMetric = () =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => 'AckOverdue' in l);
  return { deps, overdueMetric };
}

describe('WP-308b acknowledgement matching', () => {
  it('AC1 REQ-ACK-003 a 997 accepting GS06 17 and ST02 0001 sets the file we sent to accepted', async () => {
    const world = await matchWorld([x12Order()]);
    const { tracking } = world.adapters;
    await tracking.resetCounter(TENANT, `ctl:x12:gs:${BUYER}`, 16n);
    const { files, contents } = await send(world);
    const [file] = files as [Artifact];
    expect(contents[0]).toContain('*17*X*005010~ST*850*0001~');
    // CR-034 part 2: the envelope recorded the GS06 as an outbound control-number item.
    expect(
      await tracking.getControlNumber(TENANT, {
        partnerId: BUYER,
        standard: 'x12',
        level: 'gs',
        direction: 'out',
        value: '17',
      }),
    ).toMatchObject({ artifactId: file.id });

    const ack = await ingest(world, x12Ack('997', '17', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(ack.messageType).toBe(ACK_997.messageType);
    const matched = await read(world, file.id);
    expect(matched).toMatchObject({ ackState: 'accepted', status: file.status });
    expect(matched.error).toBeUndefined();
    expect(await events(world, file.id)).toContainEqual(
      expect.objectContaining({
        level: 'info',
        code: ACK_MATCHED_EVENT_CODE,
        data: expect.objectContaining({ acknowledgementId: ack.id, ackState: 'accepted' }),
      }),
    );
  });

  it('AC2 REQ-ACK-003 a 999 rejecting one of two transaction sets gives partial', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '21', ackState: 'expected' });
    const set = (status: string) => [
      ['0001', 'A'],
      ['0002', status],
    ];
    await ingest(world, x12Ack('999', '21', set('R') as [string, string][], ['P', '2', '2', '1']));
    const partial = await read(world, file.id);
    expect(partial).toMatchObject({ ackState: 'partial', status: 'ok' });
    expect(partial.error).toBeUndefined();
  });

  it('AC2 REQ-ACK-003 Q-258 a 999 rejecting both sets gives rejected, an ACK_REJECTED event and the error, still ok', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '22', ackState: 'expected' });
    const sets: [string, string][] = [
      ['0001', 'R'],
      ['0002', 'R'],
    ];
    const ack = await ingest(world, x12Ack('999', '22', sets, ['R', '2', '2', '0']));
    const rejected = await read(world, file.id);
    expect(rejected).toMatchObject({
      ackState: 'rejected',
      status: 'ok',
      stage: 'sent',
      error: { code: 'ACK_REJECTED', details: { acknowledgementId: ack.id } },
    });
    expect(await events(world, file.id)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'ACK_REJECTED' }),
    );
    expect(await world.adapters.tracking.getRunCounts(TENANT, file.runId)).toEqual({
      pending: 0,
      ok: 1,
      error: 0,
    });
  });

  it('WP-308d AC6 REQ-ACK-003 Q-445 a 999 with ST03, as the AC1 golden writes it, still matches', async () => {
    const golden = join(fixturesRoot(), 'x12-acks', '999-st03', 'expected-output.x12');
    const set = /ST\*999\*.*~SE\*\d+\*\d+~/.exec(readFileSync(golden, 'latin1'))?.[0];
    expect(set).toMatch(/^ST\*999\*0001\*005010X231A1~ZGR\*ZZ\*11\*005010~/);
    const world = await matchWorld([], [ACK_997, ACK_999_ST03]);
    const file = await sentFile(world, { gs06: '11', ackState: 'expected' });
    const ack = await ingest(world, x12Interchange(set ?? ''));
    expect(ack.messageType).toBe(ACK_999_ST03.messageType);
    expect(await read(world, file.id)).toMatchObject({ ackState: 'partial', status: 'ok' });
  });

  it('AC2 REQ-ACK-003 without a group status the set statuses decide', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '23' });
    const sets: [string, string][] = [
      ['0001', 'A'],
      ['0002', 'R'],
    ];
    await ingest(world, x12Ack('997', '23', sets, ['']));
    expect(await read(world, file.id)).toMatchObject({ ackState: 'partial' });
  });

  it('AC3 REQ-ACK-003 a CONTRL with UNB and UNH references matches the outbound EDIFACT interchange', async () => {
    const world = await matchWorld([edifactOrder()]);
    await world.adapters.tracking.resetCounter(TENANT, `ctl:edifact:unb:${BUYER}`, 99n);
    const { files } = await send(world);
    const [file] = files as [Artifact];
    expect(file.controlRef).toBe('100');
    await ingest(world, contrl('100', '7', ['1+ORDERS:D:96A:UN+7']));
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted' });
  });

  it('AC3 REQ-ACK-003 R.1186 1.3.2 UCI 4 rejects; UCI 7 with every message rejected by UCM 4 rejects too', async () => {
    const world = await matchWorld();
    const edifact = { editype: 'edifact' as const, ackState: 'expected' as const };
    const whole = await sentFile(world, { ...edifact, controlRef: '301' });
    const message = await sentFile(world, { ...edifact, controlRef: '302' });
    await ingest(world, contrl('301', '4'));
    await ingest(world, contrl('302', '7', ['1+ORDERS:D:96A:UN+4']));
    for (const file of [whole, message]) {
      expect(await read(world, file.id)).toMatchObject({
        ackState: 'rejected',
        error: { code: 'ACK_REJECTED' },
      });
    }
  });

  it('AC4 REQ-ACK-003 an acknowledgement from another partner with the same numbers does not match', async () => {
    const world = await matchWorld();
    const x12 = await sentFile(world, { gs06: '31', ackState: 'expected' });
    const edifact = await sentFile(world, {
      editype: 'edifact',
      controlRef: '31',
      ackState: 'expected',
    });
    const fromSupplier = await ingest(
      world,
      x12Ack('997', '31', [['0001', 'A']], ['A', '1', '1', '1'], 'DEMORECEIVER'),
    );
    expect(fromSupplier.fromPartnerId).toBe(SUPPLIER);
    const contrlFromSupplier = await ingest(world, contrl('31', '7', [], 'SPURSUPPLIER'));
    for (const file of [x12, edifact]) {
      expect(await read(world, file.id)).toMatchObject({ ackState: 'expected', version: 1 });
    }
    for (const ack of [fromSupplier, contrlFromSupplier]) {
      expect(await events(world, ack.id)).toContainEqual(
        expect.objectContaining({ level: 'warn', code: ACK_UNMATCHED_EVENT_CODE }),
      );
    }
  });

  it('AC4a CR-032 a 997 for a file whose partner does not acknowledge is matched, and the file never becomes overdue', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '41' });
    expect(file).toMatchObject({ ackState: 'none' });
    expect(file.ackDueAt).toBeUndefined();
    await ingest(world, x12Ack('997', '41', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted' });

    const unanswered = await sentFile(world, { gs06: '42' });
    const { deps } = sweeper(world);
    const later = new Date(world.adapters.clock.now().getTime() + 30 * 24 * HOUR);
    expect(await sweepOverdueAcks(deps, later)).toEqual({ overdue: 0 });
    expect(await read(world, unanswered.id)).toMatchObject({ ackState: 'none', version: 1 });
  });

  it('REQ-ACK-003 CR-034 point 1 a later acknowledgement replaces the result, with an event naming both', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '51', ackState: 'expected' });
    await ingest(world, x12Ack('997', '51', [['0001', 'R']], ['R', '1', '1', '0']));
    expect(await read(world, file.id)).toMatchObject({ ackState: 'rejected' });
    await ingest(world, x12Ack('997', '51', [['0001', 'A']], ['A', '1', '1', '1']));
    const accepted = await read(world, file.id);
    expect(accepted.ackState).toBe('accepted');
    expect(accepted.error).toBeUndefined();
    expect(await events(world, file.id)).toContainEqual(
      expect.objectContaining({
        level: 'info',
        code: ACK_REPLACED_EVENT_CODE,
        data: expect.objectContaining({ previous: 'rejected', ackState: 'accepted' }),
      }),
    );
  });

  it('REQ-ACK-003 CR-034 point 2 of several files with one reference the newest sent before it wins, with a warning', async () => {
    const world = await matchWorld();
    const edifact = {
      editype: 'edifact' as const,
      controlRef: '61',
      ackState: 'expected' as const,
    };
    const older = await sentFile(world, edifact);
    world.adapters.clock.advanceSeconds(60);
    const newer = await sentFile(world, edifact);
    world.adapters.clock.advanceSeconds(60);
    await ingest(world, contrl('61', '7'));
    expect(await read(world, older.id)).toMatchObject({ ackState: 'expected' });
    expect(await read(world, newer.id)).toMatchObject({ ackState: 'accepted' });
    expect(await events(world, newer.id)).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        code: ACK_AMBIGUOUS_EVENT_CODE,
        data: expect.objectContaining({ candidates: [older.id, newer.id] }),
      }),
    );
  });

  it('REQ-ACK-003 CR-034 point 3 an acceptance with errors counts as accepted and keeps its notes', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '71', ackState: 'expected' });
    await ingest(world, x12Ack('997', '71', [['0001', 'E*5']], ['E', '1', '1', '1']));
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted' });
    expect(await events(world, file.id)).toContainEqual(
      expect.objectContaining({
        code: ACK_NOTES_EVENT_CODE,
        data: expect.objectContaining({
          notes: expect.arrayContaining([{ ref: '0001', status: 'E', codes: ['5'] }]),
        }),
      }),
    );
  });

  it('REQ-ACK-003 an acknowledgement after overdue records its result', async () => {
    const world = await matchWorld();
    const due = new Date(world.adapters.clock.now().getTime() - HOUR).toISOString();
    const file = await sentFile(world, { gs06: '81', ackState: 'expected', ackDueAt: due });
    const { deps } = sweeper(world);
    expect(await sweepOverdueAcks(deps, world.adapters.clock.now())).toEqual({ overdue: 1 });
    await ingest(world, x12Ack('997', '81', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted', ackDueAt: due });
  });

  it('REQ-ENG-005 running the job of an acknowledgement again writes no second result', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '91', ackState: 'expected' });
    const text = x12Ack('997', '91', [['0001', 'A']], ['A', '1', '1', '1']);
    const { id } = await receive(world, bytesOf(text));
    const stage = createProcessStage([createAckMatchStep(), createTranslateStep()]);
    const handler = createQueueHandler('process', [stage], world.deps);
    await handler([received(jobFor(id))]);
    const once = await read(world, file.id);
    // The flip already happened, so the second delivery does nothing.
    await handler([received(jobFor(id), 2)]);
    expect(await read(world, file.id)).toEqual(once);
    expect((await codes(world, file.id)).filter((c) => c === ACK_MATCHED_EVENT_CODE)).toHaveLength(
      1,
    );
  });

  it('WP-909a AC6 REQ-ACK-003 Q-1181 a 997 for the ZZ group of an outbound ZZ1 file sets it to accepted', async () => {
    const world = await matchWorld([x12Order('PO-1', 'ZZ1')], undefined, {
      envelopeProfiles: [
        profile('p-edifact', EDIFACT_SETTINGS),
        profile('p-x12', { ...X12_SETTINGS, functionalIds: { ZZ1: 'ZZ' } }),
      ],
    });
    await world.adapters.tracking.resetCounter(TENANT, `ctl:x12:gs:${BUYER}`, 40n);
    const { files, contents } = await send(world);
    const [file] = files as [Artifact];
    expect(contents[0]).toContain('~GS*ZZ*');
    expect(contents[0]).toContain('*41*X*005010~ST*ZZ1*0001~');
    const body = ['ZGR*ZZ*41', 'ZSR*ZZ1*0001', 'ZSS*A', 'ZGS*A*1*1*1'];
    const set = ['ST*997*0001', ...body, `SE*${body.length + 2}*0001`].map((s) => `${s}~`);
    await ingest(world, x12Interchange(set.join('')));
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted' });
  });

  it('CR-034 part 2 a merged X12 file records the GS06 of its group', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [x12Order('A'), x12Order('B')]);
    const { ids } = await receiveRun(world);
    await processAll(world, ids);
    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);
    const [file] = await deliveredFiles(world, delivered);
    expect(
      await world.adapters.tracking.getControlNumber(TENANT, {
        partnerId: BUYER,
        standard: 'x12',
        level: 'gs',
        direction: 'out',
        value: '1',
      }),
    ).toMatchObject({ artifactId: file?.artifact.id });
  });
});

describe('WP-308b overdue sweep', () => {
  it('AC5 REQ-ACK-004 marks an item due an hour ago overdue with ACK_OVERDUE, leaves one not yet due, and a second run changes nothing', async () => {
    const world = await matchWorld();
    const now = world.adapters.clock.now();
    const at = (offset: number) => new Date(now.getTime() + offset).toISOString();
    const late = await sentFile(world, { ackState: 'expected', ackDueAt: at(-HOUR) });
    const early = await sentFile(world, { ackState: 'expected', ackDueAt: at(HOUR) });
    // Due earlier in the current hour bucket, and later in it.
    const sameHourDue = await sentFile(world, { ackState: 'expected', ackDueAt: at(-60_000) });
    const sameHourLater = await sentFile(world, { ackState: 'expected', ackDueAt: at(60_000) });
    const { deps, overdueMetric } = sweeper(world);

    expect(await sweepOverdueAcks(deps, now)).toEqual({ overdue: 2 });
    for (const file of [late, sameHourDue]) {
      const overdue = await read(world, file.id);
      expect(overdue).toMatchObject({ ackState: 'overdue', status: 'ok', version: 2 });
      expect(await events(world, file.id)).toContainEqual(
        expect.objectContaining({ level: 'warn', code: 'ACK_OVERDUE' }),
      );
    }
    for (const file of [early, sameHourLater]) {
      expect(await read(world, file.id)).toMatchObject({ ackState: 'expected', version: 1 });
    }
    expect(overdueMetric()).toEqual([expect.objectContaining({ AckOverdue: 2 })]);

    expect(await sweepOverdueAcks(deps, now)).toEqual({ overdue: 0 });
    expect(await read(world, late.id)).toMatchObject({ version: 2 });
    expect((await codes(world, late.id)).filter((c) => c === 'ACK_OVERDUE')).toHaveLength(1);
    expect(overdueMetric()).toHaveLength(1);
  });

  it('AC5 REQ-ACK-004 the sweep pages through a shard with many items', async () => {
    const world = await matchWorld();
    const due = new Date(world.adapters.clock.now().getTime() - HOUR).toISOString();
    const files = await Promise.all(
      Array.from({ length: 250 }, () => sentFile(world, { ackState: 'expected', ackDueAt: due })),
    );
    const { deps } = sweeper(world);
    expect(await sweepOverdueAcks(deps, world.adapters.clock.now())).toEqual({ overdue: 250 });
    const states = await Promise.all(files.map(async (f) => (await read(world, f.id)).ackState));
    expect(new Set(states)).toEqual(new Set(['overdue']));
  });

  it('AC5 REQ-ACK-004 items older than the lookback are left for an operator', async () => {
    const world = await matchWorld();
    const due = new Date(world.adapters.clock.now().getTime() - 5 * HOUR).toISOString();
    const file = await sentFile(world, { ackState: 'expected', ackDueAt: due });
    const { deps } = sweeper(world);
    const now = world.adapters.clock.now();
    expect(await sweepOverdueAcks(deps, now, { lookbackHours: 2 })).toEqual({ overdue: 0 });
    expect(await sweepOverdueAcks(deps, now, { lookbackHours: 5 })).toEqual({ overdue: 1 });
    expect(await read(world, file.id)).toMatchObject({ ackState: 'overdue' });
  });

  it('AC6 REQ-ACK-004 items acknowledged before the sweep are not marked overdue', async () => {
    const world = await matchWorld();
    const due = new Date(world.adapters.clock.now().getTime() - HOUR).toISOString();
    const file = await sentFile(world, { gs06: '95', ackState: 'expected', ackDueAt: due });
    await ingest(world, x12Ack('997', '95', [['0001', 'A']], ['A', '1', '1', '1']));
    const { deps } = sweeper(world);
    expect(await sweepOverdueAcks(deps, world.adapters.clock.now())).toEqual({ overdue: 0 });
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted' });
    expect(await codes(world, file.id)).not.toContain('ACK_OVERDUE');
  });
});

describe('WP-308c acknowledgements skip translation', () => {
  /** A rule that sends an acknowledgement type to the world's one mapping version. */
  const ackRule = (
    messageType: string,
    over: Partial<CompiledTranslationRule> = {},
  ): CompiledTranslationRule => ({
    id: `rule-${messageType}`,
    fromEditype: messageType === 'CONTRL' ? 'edifact' : 'x12',
    fromMessageType: messageType,
    alt: '',
    mappingId: 'm1',
    mappingVersionId: 'm1-v3',
    priority: 0,
    ...over,
  });

  const addRules = async (world: World, ...rules: CompiledTranslationRule[]): Promise<void> => {
    const { translationRules } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, { translationRules: [...translationRules, ...rules] });
  };

  const skipped = expect.objectContaining({
    level: 'info',
    code: ACK_NOT_TRANSLATED_EVENT_CODE,
  });

  it('Q-285 AC1 REQ-ACK-003 a matched 997 with no rule ends ok without translation, and its run has no error', async () => {
    const world = await matchWorld();
    const file = await sentFile(world, { gs06: '111', ackState: 'expected' });
    const ack = await ingest(world, x12Ack('997', '111', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(ack).toMatchObject({ status: 'ok', stage: 'parsed' });
    expect(ack.error).toBeUndefined();
    expect(ack.mappingVersionId).toBeUndefined();
    expect(await documentsOf(world, ack.id)).toEqual([]);
    expect(await events(world, ack.id)).toContainEqual(skipped);
    expect(await world.adapters.tracking.getRunCounts(TENANT, ack.runId)).toMatchObject({
      pending: 0,
      error: 0,
    });
    expect(world.metrics).not.toContainEqual(expect.objectContaining({ Code: 'NO_TRANSLATION' }));
    // Matching is as WP-308b left it.
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted', status: 'ok' });
    expect(await codes(world, file.id)).toContain(ACK_MATCHED_EVENT_CODE);
  });

  it('Q-285 AC2 an unmatched CONTRL with no rule ends ok, keeping its ACK_UNMATCHED warning', async () => {
    const world = await matchWorld();
    const ack = await ingest(world, contrl('112', '7'));
    expect(ack).toMatchObject({ status: 'ok', messageType: CONTRL.messageType });
    expect(ack.error).toBeUndefined();
    const all = await events(world, ack.id);
    expect(all).toContainEqual(
      expect.objectContaining({ level: 'warn', code: ACK_UNMATCHED_EVENT_CODE }),
    );
    expect(all).toContainEqual(skipped);
    expect(await world.adapters.tracking.getRunCounts(TENANT, ack.runId)).toMatchObject({
      error: 0,
    });
  });

  it('Q-285 AC3 a 999 for which a rule resolves is translated and its output enveloped', async () => {
    const world = await matchWorld([x12Order('ACK-FWD')]);
    await addRules(world, ackRule(ACK_999.messageType));
    const file = await sentFile(world, { gs06: '113', ackState: 'expected' });
    const ack = await ingest(world, x12Ack('999', '113', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(ack).toMatchObject({ status: 'ok', mappingVersionId: 'm1-v3' });
    expect(await codes(world, ack.id)).not.toContain(ACK_NOT_TRANSLATED_EVENT_CODE);
    const [output] = await documentsOf(world, ack.id);
    expect(output).toMatchObject({ direction: 'out', stage: 'translated', status: 'ok' });
    const enveloped = await documentsOf(world, output?.id ?? '');
    expect(enveloped).toMatchObject([{ kind: 'file', direction: 'out' }]);
    expect(await read(world, file.id)).toMatchObject({ ackState: 'accepted' });
  });

  it('Q-285 AC4 an acknowledgement two rules match equally still ends in AMBIGUOUS_TRANSLATION', async () => {
    const world = await matchWorld();
    const type = ACK_997.messageType;
    await addRules(world, ackRule(type, { id: 'a' }), ackRule(type, { id: 'b' }));
    const ack = await ingest(world, x12Ack('997', '114', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(ack).toMatchObject({
      status: 'error',
      error: { code: 'AMBIGUOUS_TRANSLATION', details: { ruleIds: ['a', 'b'] } },
    });
    expect(await codes(world, ack.id)).not.toContain(ACK_NOT_TRANSLATED_EVENT_CODE);
  });

  it('Q-285 AC4 REQ-SCR-010 a rule on a missing mapping version stays CONFIG_INVALID for an acknowledgement', async () => {
    const world = await matchWorld();
    await addRules(world, ackRule(ACK_997.messageType, { mappingVersionId: 'gone-v1' }));
    const ack = await ingest(world, x12Ack('997', '115', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(ack).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
  });

  it('Q-285 AC6 an acknowledgement retried from stage parsed with no rule ends ok without translation', async () => {
    const world = await matchWorld();
    const type = ACK_997.messageType;
    await addRules(world, ackRule(type, { id: 'a' }), ackRule(type, { id: 'b' }));
    const file = await sentFile(world, { gs06: '116', ackState: 'expected' });
    const failed = await ingest(world, x12Ack('997', '116', [['0001', 'A']], ['A', '1', '1', '1']));
    expect(failed).toMatchObject({ status: 'error', stage: 'parsed' });
    const matched = await read(world, file.id);
    expect(matched.ackState).toBe('accepted');

    const { translationRules } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      translationRules: translationRules.filter((r) => r.fromMessageType !== type),
    });
    const runs = createRunFunctions(world.deps);
    const { run, problems } = await runs.retryArtifacts(TENANT, [failed.id], 'tester');
    expect(problems).toEqual([]);
    await work(world);

    const retried = await read(world, failed.id);
    expect(retried).toMatchObject({ status: 'ok', stage: 'parsed', runId: run.id });
    expect(retried.error).toBeUndefined();
    expect(await documentsOf(world, failed.id)).toEqual([]);
    expect(await events(world, failed.id)).toContainEqual(skipped);
    expect(await world.adapters.tracking.getRunCounts(TENANT, run.id)).toMatchObject({
      pending: 0,
      error: 0,
    });
    // The match step does not run again: the file keeps its one result.
    expect(await read(world, file.id)).toEqual(matched);
  });
});
