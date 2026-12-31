// Shared by the acknowledgement tests: 997 and 999 grammars of the invented-set convention (Q-007),
// the invented CONTRL test grammar, a world whose sending partner asks for acknowledgements, and helpers.
import { readFileSync } from 'node:fs';
import { type AcknowledgementSettings, childId } from '@spur/domain';
import type { Node } from '@spur/edi-core';
import { type Field, type GrammarDocument, parseGrammar, type RecordDef } from '@spur/grammar';
import type { Artifact, CompiledConfig, CompiledOutboundLeg } from '@spur/ports';
import { expect } from 'vitest';
import {
  createEnvelopeStep,
  createProcessStage,
  createQueueHandler,
  createTranslateStep,
} from '../../src/index.ts';
import {
  EDIFACT_SETTINGS,
  outboundWorld,
  outLeg,
  processJob,
  profile,
  X12_SETTINGS,
} from '../envelope/support.ts';
import { events, jobFor, readObject, received, TENANT, type World } from '../framework/support.ts';
import {
  artifact,
  BUYER,
  bytesOf,
  documentsOf,
  grammarRow,
  ORDERS,
  PARTNERS,
  receive,
  treeOf,
  X12_SET,
} from '../parse/support.ts';

/** The invented CONTRL test grammar of the grammar packs (WP-308a, Q-1095), a shared grammar. */
const file = '../../../grammar-packs/test-grammars/edifact/CONTRL_22.yaml';
export const CONTRL = parseGrammar(readFileSync(new URL(file, import.meta.url), 'utf8'), 'yaml');

const fields = (tag: string, count: number, composite?: number): RecordDef => ({
  fields: Array.from({ length: count }, (_, i): Field => {
    const id = `${tag}0${i + 1}`;
    return i + 1 === composite
      ? { id, composite: [1, 2, 3].map((n) => ({ id: `${id}-0${n}`, type: 'AN' as const })) }
      : { id, type: 'AN' };
  }),
});

const one = (record: string) => ({ record, min: 1, max: 1 });

/** Invented segment ids in the shape a 997 has: the engine goes by the structure, not by ids. */
export const ACK_997: GrammarDocument = {
  ...X12_SET,
  messageType: 'DEMO_997',
  syntax: { ...X12_SET.syntax, transactionSetId: '997' },
  structure: [
    one('ST'),
    one('ZGR'),
    {
      group: 'SETS',
      min: 0,
      max: 999999,
      children: [
        one('ZSR'),
        {
          group: 'NOTES',
          min: 0,
          max: 999999,
          children: [one('ZSN'), { record: 'ZEN', min: 0, max: 99 }],
        },
        one('ZSS'),
      ],
    },
    one('ZGS'),
    one('SE'),
  ],
  records: {
    ST: X12_SET.records?.ST as RecordDef,
    SE: X12_SET.records?.SE as RecordDef,
    ZGR: fields('ZGR', 2),
    ZSR: fields('ZSR', 2),
    ZSN: fields('ZSN', 4),
    ZEN: fields('ZEN', 4),
    ZSS: fields('ZSS', 6),
    ZGS: fields('ZGS', 9),
  },
};

/** The same records with the element notes in a loop of their own and a composite position. */
export const ACK_999: GrammarDocument = {
  ...ACK_997,
  messageType: 'DEMO_999',
  syntax: { ...X12_SET.syntax, transactionSetId: '999' },
  structure: [
    one('ST'),
    one('ZGR'),
    {
      group: 'SETS',
      min: 0,
      max: 999999,
      children: [
        one('ZSR'),
        {
          group: 'NOTES',
          min: 0,
          max: 999999,
          children: [one('ZSN'), { group: 'ELEMENTS', min: 0, max: 99, children: [one('ZEN')] }],
        },
        one('ZSS'),
      ],
    },
    one('ZGS'),
    one('SE'),
  ],
  records: { ...ACK_997.records, ZGR: fields('ZGR', 3), ZEN: fields('ZEN', 4, 1) },
};

/** The 999 records with an ST record that declares ST03, the implementation convention (Q-445). */
const SET_ST = X12_SET.records?.ST as RecordDef;

export const ACK_999_ST03: GrammarDocument = {
  ...ACK_999,
  records: {
    ...ACK_999.records,
    ST: {
      fields: [
        ...(SET_ST.fields ?? []),
        { id: 'ST03', title: 'Implementation convention reference', type: 'AN', min: 1, max: 35 },
      ],
    },
  },
};

export const ACK_LEG = outLeg({ id: '01900000-0000-7000-8000-0000000000f1', seq: 9 });

export async function ackWorld(
  acknowledgement: AcknowledgementSettings | undefined,
  over: Partial<CompiledConfig> & { legs?: CompiledOutboundLeg[] } = {},
  acks: GrammarDocument[] = [ACK_997, ACK_999],
): Promise<World> {
  return outboundWorld([], {
    grammars: [
      ...[ORDERS, X12_SET, CONTRL].map((g) => grammarRow(g)),
      ...acks.map((g) => grammarRow(g, '01900000-0000-7000-8000-000000000001')),
    ],
    partners: PARTNERS.map((p) =>
      p.id === BUYER && acknowledgement ? { ...p, attributes: { acknowledgement } } : p,
    ),
    envelopeProfiles: [profile('p-edifact', EDIFACT_SETTINGS), profile('p-x12', X12_SETTINGS)],
    ...over,
  });
}

/** One invented transaction set; `body` replaces its segments between ST and SE. */
export function demoSet(ref: string, body = ['ZHD*PO-1*20261221', 'ZLN*1*SKU:A*3', 'ZTT*1']) {
  return [`ST*ZZ1*${ref}`, ...body, `SE*${body.length + 2}*${ref}`].map((s) => `${s}~`).join('');
}

/** An X12 interchange with one GS..GE per list of sets; GS06 counts from 11. */
export function x12File(groups: string[][], iea = '000000007'): string {
  const isa =
    'ISA*00*          *00*          *ZZ*DEMOSENDER     *ZZ*DEMORECEIVER   *261221*0930*^*00501*000000007*0*P*:~';
  const body = groups.map(
    (sets, i) =>
      `GS*ZZ*SENDAPP*RECVAPP*20261221*0930*${11 + i}*X*005010~${sets.join('')}GE*${sets.length}*${11 + i}~`,
  );
  return `${isa}${body.join('')}IEA*${groups.length}*${iea}~`;
}

export interface Acks {
  file: Artifact;
  documents: Artifact[];
  trees: Node[];
  files: Artifact[];
  contents: string[];
}

export async function readAcks(world: World, id: string): Promise<Acks> {
  const children = await documentsOf(world, id);
  const out = children.filter((c) => c.direction === 'out');
  // In file order: the number of the interchange or group makes the id.
  const order = Array.from({ length: 20 }, (_, i) => childId(id, 'translated', i));
  const documents = out
    .filter((c) => c.kind === 'document')
    .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const files: Artifact[] = [];
  const trees: Node[] = [];
  const contents: string[] = [];
  for (const document of documents) {
    if (document.tree !== undefined) trees.push(await treeOf(world, document));
    for (const file of await documentsOf(world, document.id)) {
      files.push(file);
      contents.push(await readObject(world, file.blob?.key ?? ''));
    }
  }
  const file = (await world.adapters.tracking.getArtifact(TENANT, id)) as Artifact;
  return { file, documents, trees, files, contents };
}

export async function acknowledge(world: World, input: string): Promise<Acks & { id: string }> {
  const { id } = await receive(world, bytesOf(input));
  await processJob(world, id);
  return { id, ...(await readAcks(world, id)) };
}

/** The segments of an X12 file without its envelope and set frame. */
export const segments = (content: string | undefined): string[] =>
  (content ?? '').split('~').filter((s) => s !== '' && !/^(ISA|GS|ST|SE|GE|IEA)[*]/.test(s));

/** Runs the job of a file that is cut in two, then the job of each chunk. */
export async function runChunks(
  world: World,
  input: string,
): Promise<{ id: string; chunks: Artifact[] }> {
  const { id } = await receive(world, input);
  await processJob(world, id);
  const stage = createProcessStage([createTranslateStep(), createEnvelopeStep()]);
  const handler = createQueueHandler('process', [stage], world.deps);
  const ids = [0, 1].map((index) => childId(id, 'received', index));
  for (const chunk of ids) expect(await handler([received(jobFor(chunk))])).toEqual([]);
  return { id, chunks: await Promise.all(ids.map((chunk) => artifact(world, chunk))) };
}

export const warnings = async (world: World, id: string) =>
  (await events(world, id)).filter((e) => e.level === 'warn');

/** The warning an acknowledgement that is due and cannot be made leaves on the inbound file. */
export const notSent = (type: string) =>
  expect.objectContaining({
    code: 'ACK_NOT_SENT',
    message: expect.stringContaining(type),
    data: { messageType: type },
  });
