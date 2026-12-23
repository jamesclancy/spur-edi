import { readFileSync } from 'node:fs';
import { childId, type JobChunk } from '@spur/domain';
import type { CompiledPartner, ControlNumberKey } from '@spur/ports';
import { fixturesRoot } from '@spur/test-fixtures';
import { describe, expect, it } from 'vitest';
import { LEASE_SECONDS } from '../../src/index.ts';
import { crashAfter, events, RUN, TENANT, type World } from '../framework/support.ts';
import {
  artifact,
  BUYER,
  documentsOf,
  grammarRow,
  interchange,
  ORDERS,
  ordersMessage,
  PARTNERS,
  parseFile,
  parseWorld,
  processFile,
  receive,
  SUPPLIER,
  X12_SET,
  X12_WHOLE,
} from './support.ts';

const fixture = (path: string): string => readFileSync(`${fixturesRoot()}/${path}`, 'utf8');
/** ISA13 000000001, GS06 1, ST02 0001, from DEMOSENDER. */
const X12 = fixture('x12/demo-canonical/input.x12');
const GROUPS = fixture('edifact/groups-canonical/input.edi');
const CODE = 'DUPLICATE_CONTROL_NUMBER';

type Policy = CompiledPartner['attributes']['duplicateControlNumberPolicy'];
const withPolicy = (policy: Policy): CompiledPartner[] =>
  PARTNERS.map((p) => ({
    ...p,
    attributes: policy === undefined ? {} : { duplicateControlNumberPolicy: policy },
  }));
const numbersWorld = (policy?: Policy): Promise<World> =>
  parseWorld({
    grammars: [X12_SET, ORDERS].map((g) => grammarRow(g)),
    partners: withPolicy(policy),
  });

const ownerOf = async (world: World, level: string, value: string, over = {}) => {
  const key: ControlNumberKey = {
    partnerId: BUYER,
    standard: 'x12',
    level,
    direction: 'in',
    value,
    ...over,
  };
  return (await world.adapters.tracking.getControlNumber(TENANT, key))?.artifactId;
};
const warnings = async (world: World, id: string) =>
  (await events(world, id)).filter((e) => e.code === CODE);

describe('inbound control numbers', () => {
  it('REQ-ENV-004 AC1 an X12 file records one item per level for its sender', async () => {
    const world = await numbersWorld('warn');
    const { file, documents } = await parseFile(world, X12);
    expect(file.status).toBe('ok');
    expect(documents).toHaveLength(1);
    expect(await ownerOf(world, 'interchange', '000000001')).toBe(file.id);
    expect(await ownerOf(world, 'group', '000000001/1')).toBe(file.id);
    expect(await ownerOf(world, 'message', '000000001/1/0001')).toBe(file.id);
    expect(await events(world, file.id)).toEqual([]);
  });

  it('REQ-ENV-004 AC1 an EDIFACT file records UNB 0020, UNG 0048 and UNH 0062', async () => {
    const world = await numbersWorld();
    const { file } = await parseFile(world, GROUPS);
    const edifact = { standard: 'edifact' };
    expect(await ownerOf(world, 'interchange', 'IC0001', edifact)).toBe(file.id);
    expect(await ownerOf(world, 'group', 'IC0001/GRP01', edifact)).toBe(file.id);
    expect(await ownerOf(world, 'message', 'IC0001/GRP01/1', edifact)).toBe(file.id);
    expect(await ownerOf(world, 'message', 'IC0001/GRP01/2', edifact)).toBe(file.id);
  });

  it.each(['warn', undefined] as const)(
    'REQ-ENV-004 Q-278 AC1 a repeat under policy %s adds a warning event and is processed',
    async (policy) => {
      const world = await numbersWorld(policy);
      const first = await parseFile(world, X12);
      const second = await parseFile(world, X12);
      expect(second.file.status).toBe('ok');
      expect(second.documents).toMatchObject([{ status: 'queued' }]);
      const firstFileId = first.file.id;
      expect(await events(world, second.file.id)).toMatchObject([
        {
          level: 'warn',
          code: CODE,
          data: {
            count: 3,
            repeats: [
              { level: 'interchange', value: '000000001', firstFileId },
              { level: 'group', value: '000000001/1', firstFileId },
              { level: 'message', value: '000000001/1/0001', firstFileId },
            ],
          },
        },
      ]);
    },
  );

  it('REQ-ENV-004 AC1 a repeat under policy error fails the file without documents', async () => {
    const world = await numbersWorld('error');
    const first = await parseFile(world, X12);
    expect(first.file.status).toBe('ok');
    const { file, documents } = await parseFile(world, X12);
    expect(file).toMatchObject({
      status: 'error',
      error: {
        code: CODE,
        details: { level: 'interchange', value: '000000001', firstFileId: first.file.id },
      },
    });
    expect(documents).toEqual([]);
  });

  it('REQ-ENV-004 Q-278 group and message numbers that restart in a new interchange are no repeats', async () => {
    const world = await numbersWorld('error');
    await parseFile(world, X12);
    const next = await parseFile(world, X12.replaceAll('000000001', '000000002'));
    expect(next.file.status).toBe('ok');
    expect(next.documents).toMatchObject([{ status: 'queued', controlRef: '0001' }]);
    expect(await events(world, next.file.id)).toEqual([]);
  });

  it('REQ-ENV-004 AC1 a message number repeated in its interchange fails that document alone', async () => {
    const world = await numbersWorld('error');
    const { file, documents } = await parseFile(
      world,
      interchange([ordersMessage('1'), ordersMessage('1'), ordersMessage('2')]),
    );
    expect(file.status).toBe('ok');
    expect(documents.map((d) => [d.status, d.error?.code])).toEqual([
      ['queued', undefined],
      ['error', CODE],
      ['queued', undefined],
    ]);
  });

  it('REQ-ENV-004 an interchange number repeated in one file is found, also by a later chunk', async () => {
    const one = interchange([ordersMessage('1')]);
    const input = one + one;
    const world = await numbersWorld('error');
    expect((await parseFile(world, input)).file.error?.code).toBe(CODE);

    const chunked = await numbersWorld('error');
    const root = await receive(chunked, input);
    const chunks: JobChunk[] = [0, 1].map((index) => ({
      index,
      offset: index * one.length,
      length: one.length,
    }));
    const ids = await chunkArtifacts(chunked, root.id, root.blob?.key ?? '', chunks);
    for (const [i, id] of ids.entries()) {
      await processFile(chunked, id, { chunk: chunks[i] as JobChunk });
    }
    expect((await artifact(chunked, ids[0] as string)).status).toBe('ok');
    expect((await artifact(chunked, ids[1] as string)).error?.code).toBe(CODE);
  });

  it('REQ-ENV-004 AC1 a repeated ISA13 is found when GS02 differs, also by a later chunk', async () => {
    const other = X12.replace('*DEMOAPP*', '*OTHERAPP*');
    expect(other).not.toBe(X12);
    const world = await numbersWorld('error');
    const { file, documents } = await parseFile(world, X12 + other);
    expect(file.error).toMatchObject({
      code: CODE,
      details: { level: 'interchange', value: '000000001', firstFileId: file.id },
    });
    expect(documents).toEqual([]);

    const chunked = await numbersWorld('error');
    const root = await receive(chunked, X12 + other);
    const chunks: JobChunk[] = [
      { index: 0, offset: 0, length: X12.length },
      { index: 1, offset: X12.length, length: other.length },
    ];
    const ids = await chunkArtifacts(chunked, root.id, root.blob?.key ?? '', chunks);
    for (const [i, id] of ids.entries()) {
      await processFile(chunked, id, { chunk: chunks[i] as JobChunk });
    }
    expect((await artifact(chunked, ids[0] as string)).status).toBe('ok');
    expect((await artifact(chunked, ids[1] as string)).error?.code).toBe(CODE);
  });

  it.each([
    ['split at ST', X12_SET],
    ['read whole', X12_WHOLE],
  ])(
    'REQ-ENV-004 AC3 two senders with one ISA13 in a file %s are no repeat',
    async (_name, set) => {
      const world = await parseWorld({
        grammars: [grammarRow(set)],
        partners: withPolicy('error'),
      });
      const [from, to] = ['DEMOSENDER     ', 'DEMORECEIVER   '];
      const swapped = X12.replace(`${from}*ZZ*${to}`, `${to}*ZZ*${from}`);
      expect(swapped).not.toBe(X12);
      const { file } = await parseFile(world, X12 + swapped);
      expect(file.status).toBe('ok');
      expect(await warnings(world, file.id)).toEqual([]);
      for (const partnerId of [BUYER, SUPPLIER]) {
        expect(await ownerOf(world, 'interchange', '000000001', { partnerId })).toBe(file.id);
      }
    },
  );

  it('REQ-ENV-004 REQ-ENG-008 chunks of one interchange do not repeat each other', async () => {
    const messages = [ordersMessage('1'), ordersMessage('2')];
    const input = interchange(messages);
    const world = await numbersWorld('error');
    const root = await receive(world, input);
    const chunks = messages.map((m, index) => ({
      index,
      offset: input.indexOf(m),
      length: m.length,
    }));
    const ids = await chunkArtifacts(world, root.id, root.blob?.key ?? '', chunks);
    for (const [i, id] of ids.entries()) {
      await processFile(world, id, { chunk: chunks[i] as JobChunk });
      expect((await artifact(world, id)).status).toBe('ok');
      expect(await documentsOf(world, id)).toMatchObject([{ status: 'queued' }]);
    }
  });

  it('REQ-ENV-004 a refused file does not take the numbers of its other interchanges', async () => {
    const world = await numbersWorld('error');
    const used = interchange([ordersMessage('1')]);
    const fresh = used.replaceAll('IC1', 'IC2');
    await parseFile(world, used);
    expect((await parseFile(world, fresh + used)).file.error?.code).toBe(CODE);
    expect((await parseFile(world, fresh)).file.status).toBe('ok');
  });

  it('REQ-ENG-004 REQ-ENV-004 AC2 a job run again after a crash finds its own numbers', async () => {
    for (const step of ['tracking.recordControlNumber', 'tracking.writeChildGroups'] as const) {
      for (const policy of ['warn', 'error'] as const) {
        const world = await numbersWorld(policy);
        const { id } = await receive(world, X12);
        const { deps, calls } = crashAfter(world, step);
        await processFile(world, id, { deps });
        expect(calls.at(-1)).toBe(step);
        world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
        expect(await processFile(world, id)).toEqual([]);
        expect((await artifact(world, id)).status).toBe('ok');
        expect(await documentsOf(world, id)).toMatchObject([{ status: 'queued' }]);
        expect(await warnings(world, id)).toEqual([]);
      }
    }
  });

  it('REQ-ENV-004 AC3 the same number from another partner is no repeat', async () => {
    const world = await numbersWorld('error');
    const input = interchange([ordersMessage('1')]);
    const first = await parseFile(world, input);
    const swapped = input.replace('SPURBUYER:ZZ+SPURSUPPLIER:ZZ', 'SPURSUPPLIER:ZZ+SPURBUYER:ZZ');
    const second = await parseFile(world, swapped);
    expect(second.file.status).toBe('ok');
    expect(await warnings(world, second.file.id)).toEqual([]);
    const at = (partnerId: string) =>
      ownerOf(world, 'interchange', 'IC1', { standard: 'edifact', partnerId });
    expect([await at(BUYER), await at(SUPPLIER)]).toEqual([first.file.id, second.file.id]);
  });

  it('REQ-ENV-004 nothing is recorded without a sending partner', async () => {
    const world = await parseWorld({ leg: { unknownPartnerPolicy: 'accept' }, partners: [] });
    const { tracking } = world.adapters;
    let recorded = 0;
    const record = tracking.recordControlNumber.bind(tracking);
    tracking.recordControlNumber = (...args) => {
      recorded += 1;
      return record(...args);
    };
    for (let i = 0; i < 2; i++) {
      const { file } = await parseFile(world, interchange([ordersMessage('1')]));
      expect(file.status).toBe('ok');
    }
    expect(recorded).toBe(0);
  });
});

async function chunkArtifacts(
  world: World,
  rootId: string,
  key: string,
  chunks: readonly JobChunk[],
): Promise<string[]> {
  const ids = chunks.map(({ index }) => childId(rootId, 'received', index));
  await world.adapters.tracking.writeChildren(
    TENANT,
    rootId,
    chunks.map(({ index, offset, length }) => ({
      id: ids[index] as string,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: RUN,
      blob: { key, offset, length },
    })),
  );
  return ids;
}
