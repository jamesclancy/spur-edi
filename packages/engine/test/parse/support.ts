// Shared by the parse tests: a memory world whose snapshot has the sample grammars, partners and
// one inbound leg, and helpers to receive a file, run the process job and read what it left.
import { readFileSync } from 'node:fs';
import { childId, type JobChunk, newId } from '@spur/domain';
import {
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  type Node,
} from '@spur/edi-core';
import { type GrammarDocument, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import type {
  Artifact,
  CompiledConfig,
  CompiledGrammar,
  CompiledInboundLeg,
  CompiledPartner,
} from '@spur/ports';
import { sampleCodeListSources } from '@spur/test-fixtures';
import {
  createProcessStage,
  createQueueHandler,
  type EngineDeps,
  type ProcessStep,
  readCdxRecord,
} from '../../src/index.ts';
import { readAll } from '../../src/read-all.ts';
import { createWorld, jobFor, RUN, received, TENANT, type World } from '../framework/support.ts';

export const CHANNEL = '01900000-0000-7000-8000-0000000000c1';
export const ROUTE = '01900000-0000-7000-8000-0000000000d1';
export const BUYER = '01900000-0000-7000-8000-0000000000e1';
export const SUPPLIER = '01900000-0000-7000-8000-0000000000e2';

const sample = (path: string, format: 'yaml' | 'json' = 'yaml'): GrammarDocument =>
  parseGrammar(
    readFileSync(new URL(`../../../grammar-packs/samples/${path}`, import.meta.url), 'utf8'),
    format,
  );

export const ORDERS = sample('edifact/ORDERS_D96A.sample.yaml');
export const X12_WHOLE = sample('x12/ZZ_DEMO_ORDER.sample.yaml');
/** The invented transaction set on its own: the structure starts at ST, so files split there. */
export const X12_SET: GrammarDocument = {
  ...X12_WHOLE,
  messageType: 'ZZ_DEMO_SET',
  structure: [
    { record: 'ST', min: 1, max: 1 },
    { record: 'ZHD', min: 1, max: 1 },
    { group: 'ZLN_LOOP', min: 1, max: 9999, children: [{ record: 'ZLN', min: 1, max: 1 }] },
    { record: 'ZTT', min: 1, max: 1 },
    { record: 'SE', min: 1, max: 1 },
  ],
};
const CSV = sample('csv/acme_order_v1.sample.yaml');
export const JSON_ORDER = sample('json/acme_order_v1.sample.json', 'json');
const XML = sample('xml/acme_order_v1.sample.yaml');
export const ALL_GRAMMARS = [ORDERS, X12_WHOLE, CSV, JSON_ORDER, XML];

export const compiled = (doc: GrammarDocument) =>
  loadGrammar(`${doc.editype}/${doc.messageType}@${doc.version}`, grammarSource([doc])).compiled;

export const registry = createCodecRegistry();
export const validateFields = createFieldValidator({
  codeLists: codeListLookup(sampleCodeListSources()),
});

export const grammarRow = (doc: GrammarDocument, tenantId?: string): CompiledGrammar => ({
  id: `${doc.editype}/${doc.messageType}@${doc.version}/${tenantId ?? 'shared'}`,
  ...(tenantId === undefined ? {} : { tenantId }),
  editype: doc.editype,
  messageType: doc.messageType,
  version: doc.version,
  checksum: '',
  body: doc as unknown as CompiledGrammar['body'],
});

const partner = (
  id: string,
  code: string,
  identifiers: CompiledPartner['identifiers'],
): CompiledPartner => ({
  id,
  code,
  name: code,
  isSelf: false,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers,
  groupIds: [],
});

export const PARTNERS: CompiledPartner[] = [
  partner(BUYER, 'BUYER', [
    { standard: 'edifact', qualifier: 'ZZ', value: 'SPURBUYER' },
    { standard: 'x12', qualifier: 'ZZ', value: 'DEMOSENDER' },
  ]),
  partner(SUPPLIER, 'SUPPLIER', [
    { standard: 'edifact', qualifier: 'ZZ', value: 'SPURSUPPLIER' },
    { standard: 'x12', qualifier: 'ZZ', value: 'DEMORECEIVER' },
  ]),
];

export interface Setup {
  leg?: Partial<CompiledInboundLeg>;
  /** Replaces the one leg made from `leg`. */
  legs?: CompiledInboundLeg[];
  grammars?: CompiledGrammar[];
  partners?: CompiledPartner[];
}

export const leg = (over: Partial<CompiledInboundLeg> = {}): CompiledInboundLeg => ({
  id: 'leg',
  channelId: CHANNEL,
  unknownPartnerPolicy: 'error',
  seq: 1,
  ...over,
});

export async function configure(world: World, setup: Setup = {}): Promise<void> {
  const config: CompiledConfig = await world.adapters.configSnapshots.current(TENANT);
  await world.adapters.configSnapshots.publish(TENANT, {
    ...config,
    version: config.version + 1,
    grammars: setup.grammars ?? ALL_GRAMMARS.map((g) => grammarRow(g)),
    partners: setup.partners ?? PARTNERS,
    codeLists: sampleCodeListSources().map(({ code, entries }) => ({
      id: code,
      code,
      name: code,
      columns: [],
      entries: Object.fromEntries(Object.keys(entries).map((value) => [value, {}])),
    })),
    routes: [
      {
        id: ROUTE,
        code: 'R',
        name: 'R',
        mode: 'translate',
        settings: {},
        inbound: setup.legs ?? [leg(setup.leg)],
        outbound: [],
      },
    ],
  });
}

export async function parseWorld(setup: Setup = {}): Promise<World> {
  const world = await createWorld();
  await configure(world, setup);
  return world;
}

export const bytesOf = (value: string | Uint8Array): Uint8Array =>
  typeof value === 'string' ? Buffer.from(value, 'utf8') : value;

/** What the receive stage leaves: the bytes under `in/` and a queued file artifact. */
export async function receive(
  world: World,
  input: string | Uint8Array,
  filename?: string,
): Promise<Artifact> {
  const id = newId(world.adapters.clock);
  const key = `t/${TENANT}/in/2026/12/23/${id}`;
  const bytes = bytesOf(input);
  await world.adapters.blobs.put(key, bytes, {
    tenantId: TENANT,
    artifactId: id,
    contentType: 'application/octet-stream',
  });
  return world.adapters.tracking.createArtifact(TENANT, {
    id,
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: RUN,
    channelId: CHANNEL,
    ...(filename === undefined ? {} : { filename }),
    blob: { key, offset: 0, length: bytes.length },
  });
}

/** Runs one process job; returns the message ids that failed. */
export function processFile(
  world: World,
  id: string,
  options: { chunk?: JobChunk; steps?: ProcessStep[]; deps?: EngineDeps } = {},
): Promise<string[]> {
  const handler = createQueueHandler(
    'process',
    [createProcessStage(options.steps)],
    options.deps ?? world.deps,
  );
  return handler([received(jobFor(id, options.chunk && { chunk: options.chunk }))]);
}

export async function artifact(world: World, id: string): Promise<Artifact> {
  const found = await world.adapters.tracking.getArtifact(TENANT, id);
  if (found === null) throw new Error(`missing artifact ${id}`);
  return found;
}

/** The child artifacts in file order. */
export async function documentsOf(world: World, id: string): Promise<Artifact[]> {
  const items = [];
  let cursor: string | undefined;
  do {
    const page = await world.adapters.tracking.listChildren(
      TENANT,
      id,
      cursor === undefined ? {} : { cursor },
    );
    items.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined);
  const found = await Promise.all(items.map((c) => artifact(world, c.childId)));
  return found.sort((a, b) => (a.blob?.offset ?? 0) - (b.blob?.offset ?? 0));
}

/** Receives `input`, runs the job and returns the file and its documents. */
export async function parseFile(world: World, input: string | Uint8Array) {
  const { id } = await receive(world, input);
  const failed = await processFile(world, id);
  return { failed, file: await artifact(world, id), documents: await documentsOf(world, id) };
}

/**
 * Like `parseFile`, for a file over the chunk limits: one chunk job reads all of it, where the
 * root's own job would cut the file. Returns the chunk's artifact as `file`.
 */
export async function parseAsOneChunk(world: World, input: string | Uint8Array) {
  const root = await receive(world, input);
  const chunk = { index: 0, offset: 0, length: bytesOf(input).length };
  const id = childId(root.id, 'received', chunk.index);
  const { offset, length } = chunk;
  await world.adapters.tracking.writeChildren(TENANT, root.id, [
    {
      id,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: RUN,
      blob: { key: root.blob?.key as string, offset, length },
    },
  ]);
  const failed = await processFile(world, id, { chunk });
  return { failed, file: await artifact(world, id), documents: await documentsOf(world, id) };
}

export async function blobText(world: World, ref: Artifact['blob']): Promise<string> {
  if (ref?.offset === undefined || ref.length === undefined) throw new Error('no blob range');
  const { key, offset, length } = ref;
  return (await readAll(await world.adapters.blobs.get(key, { offset, length }))).toString('utf8');
}

export const treeOf = async (world: World, doc: Artifact): Promise<Node> => {
  if (doc.tree === undefined) throw new Error('no tree');
  return (await readCdxRecord(world.adapters.blobs, doc.tree)) as Node;
};

/** One ORDERS message with `lines` order lines. */
export function ordersMessage(ref: string, lines = 1): string {
  const body = Array.from({ length: lines }, (_, i) => `LIN+${i + 1}++ITEM:EN'QTY+21:1'`).join('');
  return `UNH+${ref}+ORDERS:D:96A:UN'BGM+220+PO-${ref}+9'DTM+137:20261221:102'NAD+BY+B::9'NAD+SU+S::9'${body}UNS+S'UNT+${7 + 2 * lines}+${ref}'`;
}

export const interchange = (
  messages: string[],
  header = 'UNB+UNOC:3+SPURBUYER:ZZ+SPURSUPPLIER:ZZ',
): string => `${header}+261221:0930+IC1'${messages.join('')}UNZ+${messages.length}+IC1'`;

/** The issues in an artifact's error details. */
export const issuesOf = (a: Artifact | undefined): Record<string, unknown>[] =>
  (a?.error?.details?.issues ?? []) as Record<string, unknown>[];
