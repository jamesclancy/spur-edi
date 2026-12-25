// WP-324: a document retried from its failed stage is written with the grammar it was checked
// against (SPEC-Q-540 applied to restart), and a tenant grammar shadows a shared one of the same
// name and version.
import type { GrammarDocument } from '@spur/grammar';
import type { Artifact, CompiledConfig, CompiledGrammar } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { CdxWriter, readCdxIndex } from '../../src/cdx/index.ts';
import { createRunFunctions, LEASE_SECONDS } from '../../src/index.ts';
import { GrammarLookup } from '../../src/parse/config.ts';
import { documentGrammar } from '../../src/parse/restart.ts';
import { readAll } from '../../src/read-all.ts';
import {
  DEMO_850,
  EDIFACT_SETTINGS,
  outboundWorld,
  outLeg,
  profile,
  x12Order,
} from '../envelope/support.ts';
import { crashAfter, sweepExpiredLeases, TENANT, type World } from '../framework/support.ts';
import {
  deliveredFiles,
  engine,
  mergeWorld,
  processAll,
  pumpAll,
  receiveRun,
} from '../merge/support.ts';
import { SMALL } from '../receive/support.ts';
import {
  ACTOR,
  atStage,
  descendants,
  filesIn,
  flowWorld,
  pushAndWork,
  work,
} from '../runs/support.ts';
import { jsonOrder, publish } from '../translate/support.ts';
import {
  ALL_GRAMMARS,
  artifact,
  documentsOf,
  grammarRow,
  interchange,
  ORDERS,
  ordersMessage,
  parseFile,
  parseWorld,
} from './support.ts';

/**
 * A grammar of the same name, at version 2 by default, that swaps two fields of a record, so a
 * document written with it has the two values the other way round.
 */
function swapped(
  doc: GrammarDocument,
  record: string,
  a: string,
  b: string,
  version = 2,
): GrammarDocument {
  const copy = structuredClone(doc);
  const fields = copy.records?.[record]?.fields ?? [];
  const i = fields.findIndex((f) => f.id === a);
  const j = fields.findIndex((f) => f.id === b);
  [fields[i], fields[j]] = [
    fields[j] as (typeof fields)[number],
    fields[i] as (typeof fields)[number],
  ];
  return { ...copy, version };
}
const ORDERS_V2 = swapped(ORDERS, 'BGM', '1004', '1225');
const DEMO_850_V2 = swapped(DEMO_850, 'ZHD', 'ZHD01', 'ZHD02');

const only = <T>(items: T[]): T => {
  expect(items).toHaveLength(1);
  return items[0] as T;
};

async function setConfig(world: World, change: (c: CompiledConfig) => Partial<CompiledConfig>) {
  await publish(world, change(await world.adapters.configSnapshots.current(TENANT)));
}

const retry = async (world: World, id: string) => {
  const { problems } = await createRunFunctions(world.deps).retryArtifacts(TENANT, [id], ACTOR);
  expect(problems).toEqual([]);
};

/** A passthrough EDIFACT document (grammar ORDERS_D96A for UNH type ORDERS) without an outbound leg. */
async function failedPassthrough() {
  const world = await flowWorld();
  await setConfig(world, ({ routes }) => ({
    routes: routes.map((r) => ({ ...r, mode: 'passthrough', outbound: [] })),
  }));
  const file = await pushAndWork(world, SMALL);
  const failed = only(await documentsOf(world, file.id));
  expect(failed).toMatchObject({
    stage: 'parsed',
    messageType: 'ORDERS_D96A',
    error: { code: 'NO_OUTBOUND_LEG' },
  });
  return { world, failed };
}

/** Restores the outbound leg, with an EDIFACT profile, and sets the grammars. */
const repairPassthrough = (world: World, grammars?: (g: CompiledGrammar[]) => CompiledGrammar[]) =>
  setConfig(world, (c) => ({
    routes: c.routes.map((r) => ({ ...r, outbound: [outLeg()] })),
    envelopeProfiles: [profile('p', EDIFACT_SETTINGS)],
    ...(grammars === undefined ? {} : { grammars: grammars(c.grammars) }),
  }));

/** A translated X12 DEMO_850 document (ST01 850) without an outbound leg. */
async function failedTranslated() {
  const world = await outboundWorld([x12Order('PO-1')], { legs: [] });
  const file = await pushFile(world);
  const failed = only(atStage(await descendants(world, file), 'translated'));
  expect(failed).toMatchObject({
    editype: 'x12',
    messageType: 'DEMO_850',
    error: { code: 'NO_OUTBOUND_LEG' },
  });
  return { world, failed };
}

async function pushFile(world: World): Promise<string> {
  const { ids } = await receiveRun(world);
  expect(await processAll(world, ids)).toEqual([]);
  await work(world);
  return ids[0] as string;
}

const repairTranslated = (world: World, grammars?: (g: CompiledGrammar[]) => CompiledGrammar[]) =>
  setConfig(world, (c) => ({
    routes: c.routes.map((r) => ({ ...r, outbound: [outLeg()] })),
    ...(grammars === undefined ? {} : { grammars: grammars(c.grammars) }),
  }));

/** The bytes of the file enveloped from a document. */
async function envelopedText(world: World, document: Artifact): Promise<string> {
  const file = only(
    (await documentsOf(world, document.id)).filter(
      (a) => a.kind === 'file' && a.direction === 'out',
    ),
  );
  const { blob } = file;
  if (blob === undefined) throw new Error('no blob');
  return Buffer.from(await readAll(await world.adapters.blobs.get(blob.key))).toString('utf8');
}

const withTenant =
  (doc: GrammarDocument, keepShared = true) =>
  (grammars: CompiledGrammar[]): CompiledGrammar[] => [
    ...grammars.filter(
      (g) => keepShared || g.tenantId !== undefined || g.messageType !== doc.messageType,
    ),
    grammarRow(doc, TENANT),
  ];

describe('WP-324 a retried document keeps its grammar', () => {
  it('Q-540 REQ-ENG-020 AC1 a retried passthrough document keeps its grammar and is delivered', async () => {
    const { world, failed } = await failedPassthrough();
    await repairPassthrough(world);
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok', stage: 'parsed' });
    const sent = Object.values(await filesIn(world.folders.out));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("UNH+1+ORDERS:D:96A:UN'BGM+220+PO-1+9'");
  });

  it('Q-540 REQ-ENG-005 AC3 a retried passthrough document is written with version 1 after version 2 is published', async () => {
    const { world, failed } = await failedPassthrough();
    await repairPassthrough(world, withTenant(ORDERS_V2));
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok', stage: 'parsed' });
    const sent = Object.values(await filesIn(world.folders.out));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("BGM+220+PO-1+9'");
  });

  it('Q-540 AC3 with version 1 gone the passthrough retry is written with version 2', async () => {
    const { world, failed } = await failedPassthrough();
    await repairPassthrough(world, withTenant(ORDERS_V2, false));
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok', stage: 'parsed' });
    const sent = Object.values(await filesIn(world.folders.out));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("BGM+220+9+PO-1'");
  });

  it('Q-540 REQ-ENG-030 AC2 a translated X12 document retried from translated is written with its grammar', async () => {
    const { world, failed } = await failedTranslated();
    await repairTranslated(world);
    await retry(world, failed.id);
    await work(world);
    const done = await artifact(world, failed.id);
    expect(done).toMatchObject({ status: 'ok', stage: 'translated' });
    const text = await envelopedText(world, done);
    expect(text).toContain('ST*850*');
    expect(text).toContain('ZHD*PO-1*20261221~');
  });

  it('Q-540 REQ-ENG-005 AC3 a translated document is written with version 1 after version 2 is published', async () => {
    const { world, failed } = await failedTranslated();
    await repairTranslated(world, withTenant(DEMO_850_V2));
    await retry(world, failed.id);
    await work(world);
    const done = await artifact(world, failed.id);
    expect(done).toMatchObject({ status: 'ok', stage: 'translated' });
    expect(await envelopedText(world, done)).toContain('ZHD*PO-1*20261221~');
  });

  it('Q-540 AC3 with version 1 gone the translated retry is written with version 2', async () => {
    const { world, failed } = await failedTranslated();
    await repairTranslated(world, withTenant(DEMO_850_V2, false));
    await retry(world, failed.id);
    await work(world);
    const done = await artifact(world, failed.id);
    expect(done).toMatchObject({ status: 'ok', stage: 'translated' });
    expect(await envelopedText(world, done)).toContain('ZHD*20261221*PO-1~');
  });

  it('Q-540 REQ-ENG-005 AC7 a re-run of the retry after a crash writes the same bytes', async () => {
    const clean = await failedTranslated();
    await repairTranslated(clean.world, withTenant(DEMO_850_V2));
    await retry(clean.world, clean.failed.id);
    await work(clean.world);
    const expected = await envelopedText(clean.world, await artifact(clean.world, clean.failed.id));

    const { world, failed } = await failedTranslated();
    await repairTranslated(world, withTenant(DEMO_850_V2));
    await retry(world, failed.id);
    await work(world, crashAfter(world, 'blobs.put', 1).deps);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS * 2);
    await sweepExpiredLeases(world);
    await work(world);
    const done = await artifact(world, failed.id);
    expect(done).toMatchObject({ status: 'ok', stage: 'translated' });
    expect(expected).toContain('ZHD*PO-1*20261221~');
    expect(await envelopedText(world, done)).toBe(expected);
  });
});

/**
 * Runs `fn` while the engine writes chunk objects as it did before WP-324: `appendGrammar` writes
 * nothing, so a stored tree is followed by whatever record came next.
 */
async function inOldLayout<T>(fn: () => Promise<T>): Promise<T> {
  const append = CdxWriter.prototype.append;
  const spy = vi.spyOn(CdxWriter.prototype, 'append').mockImplementation(function (
    this: CdxWriter,
    kind,
    artifactId,
    body,
  ) {
    const keys = typeof body === 'object' && body !== null ? Object.keys(body) : [];
    if (kind === 'output' && keys.length === 1 && keys[0] === 'grammar') return -1;
    return append.call(this, kind, artifactId, body);
  });
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

/** The kinds and artifact ids of the records of the chunk object a stored tree is in. */
async function layoutOf(world: World, document: Artifact): Promise<string[]> {
  const key = document.tree?.key ?? '';
  const index = readCdxIndex(await readAll(await world.adapters.blobs.get(key)));
  return index.map((e) => `${e.kind}:${e.artifactId}`);
}

describe('WP-324 AC4 a document stored before WP-324 is retried as before', () => {
  it('Q-540 AC4 a document retried from parsed, whose tree is followed by the next tree, takes the lookup of its file plan', async () => {
    const world = await flowWorld();
    await setConfig(world, ({ routes }) => ({
      routes: routes.map((r) => ({ ...r, mode: 'passthrough', outbound: [] })),
    }));
    const file = await inOldLayout(() =>
      pushAndWork(world, interchange([ordersMessage('1'), ordersMessage('2')])),
    );
    const [first, second] = await documentsOf(world, file.id);
    if (first === undefined || second === undefined) throw new Error('two documents expected');
    expect(first).toMatchObject({ stage: 'parsed', error: { code: 'NO_OUTBOUND_LEG' } });
    // The layout main writes: one tree after the other, no grammar records.
    expect(await layoutOf(world, first)).toEqual([`tree:${first.id}`, `tree:${second.id}`]);

    // As before WP-324: the plan finds the newest grammar, here the tenant's version 2.
    await repairPassthrough(world, withTenant(ORDERS_V2));
    await retry(world, first.id);
    await work(world);
    expect(await artifact(world, first.id)).toMatchObject({ status: 'ok', stage: 'parsed' });
    const sent = Object.values(await filesIn(world.folders.out));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("BGM+220+9+PO-1'");
  });

  it('Q-540 AC4 a document retried from translated, whose tree is followed by another merged member, takes the lookup by message type', async () => {
    const world = await outboundWorld([x12Order('PO-1'), jsonOrder('PO-7')], {
      legs: [outLeg({ editype: 'x12', mergePolicy: { kind: 'per-run' } })],
    });
    const file = await inOldLayout(() => pushFile(world));
    const outputs = atStage(await descendants(world, file), 'translated');
    const x12 = outputs.find((o) => o.editype === 'x12');
    const json = outputs.find((o) => o.editype === 'json');
    if (x12 === undefined || json === undefined) throw new Error('two outputs expected');
    expect(json).toMatchObject({ status: 'error', error: { code: 'NO_OUTBOUND_LEG' } });
    // The JSON output's tree is followed by the X12 output's merge record, `{ tree, grammar }`,
    // which names DEMO_850@1: not the JSON document's grammar.
    const layout = await layoutOf(world, json);
    expect(layout.slice(layout.indexOf(`output:${json.id}`))).toEqual([
      `output:${json.id}`,
      `output:${x12.id}`,
    ]);

    await setConfig(world, (c) => ({
      routes: c.routes.map((r) => ({
        ...r,
        outbound: [...r.outbound, outLeg({ id: 'json', editype: 'json', seq: 2 })],
      })),
    }));
    await retry(world, json.id);
    await work(world);
    const done = await artifact(world, json.id);
    expect(done).toMatchObject({ status: 'ok', stage: 'translated' });
    expect(JSON.parse(await envelopedText(world, done))).toMatchObject({
      header: { orderNumber: 'PO-7' },
    });
  });
});

describe('WP-324 SPEC-Q-540 the grammar of a retried document', () => {
  const lookup = (rows: CompiledGrammar[]) =>
    new GrammarLookup({ grammars: rows } as Pick<CompiledConfig, 'grammars'> as CompiledConfig);
  const id = ({ grammar }: { grammar: GrammarDocument }) =>
    `${grammar.messageType}@${grammar.version}`;
  const rows = [...ALL_GRAMMARS, DEMO_850].map((g) => grammarRow(g));

  it('Q-540 AC3 the stored name and version win; a version gone gives the newest of the name', () => {
    const grammars = lookup([...rows, grammarRow(DEMO_850_V2, TENANT)]);
    const v1 = { messageType: 'DEMO_850', version: 1 };
    expect(id(documentGrammar(grammars, 'x12', 'DEMO_850', v1))).toBe('DEMO_850@1');
    const gone = { messageType: 'DEMO_850', version: 7 };
    expect(id(documentGrammar(grammars, 'x12', 'DEMO_850', gone))).toBe('DEMO_850@2');
  });

  it('Q-540 AC4 a document stored without a grammar gets the one its message type names, then the envelope lookup', () => {
    const grammars = lookup(rows);
    expect(id(documentGrammar(grammars, 'x12', 'DEMO_850', undefined))).toBe('DEMO_850@1');
    expect(id(documentGrammar(grammars, 'x12', '850', undefined))).toBe('DEMO_850@1');
    expect(() => documentGrammar(grammars, 'x12', 'NONE', undefined)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

describe('WP-324 a tenant grammar shadows a shared one of the same name and version', () => {
  const lookup = (rows: CompiledGrammar[]) =>
    new GrammarLookup({ grammars: rows } as Pick<CompiledConfig, 'grammars'> as CompiledConfig);
  /** The ids of the ZHD fields, in the order the grammar gives them. */
  const zhd = (g: { grammar: GrammarDocument } | undefined) =>
    g?.grammar.records?.ZHD?.fields?.map((f) => f.id);
  const TENANT_850 = swapped(DEMO_850, 'ZHD', 'ZHD01', 'ZHD02', 1);
  const shadowed = [grammarRow(DEMO_850), grammarRow(TENANT_850, TENANT)];

  it('REQ-GRM-002 AC5 GrammarLookup.at, find and forEnvelope give the tenant grammar', () => {
    for (const rows of [shadowed, [...shadowed].reverse()]) {
      const grammars = lookup(rows);
      expect(zhd(grammars.at('x12', 'DEMO_850', 1))).toEqual(['ZHD02', 'ZHD01', 'ZHD03']);
      expect(zhd(grammars.find('x12', 'DEMO_850'))).toEqual(['ZHD02', 'ZHD01', 'ZHD03']);
      expect(zhd(grammars.forEnvelope('x12', { type: '850', version: undefined }))).toEqual([
        'ZHD02',
        'ZHD01',
        'ZHD03',
      ]);
    }
  });

  it('REQ-GRM-002 AC6 a tenant grammar that extends a shared base of another name resolves its base', () => {
    const own: GrammarDocument = {
      grammar: 1,
      editype: 'x12',
      messageType: 'TENANT_850',
      version: 1,
      extends: 'x12/DEMO_850@1',
      records: {},
    };
    const grammars = lookup([...shadowed, grammarRow(own, TENANT)]);
    const found = grammars.at('x12', 'TENANT_850', 1);
    expect(found?.grammar.messageType).toBe('TENANT_850');
    expect(zhd(found)).toEqual(['ZHD02', 'ZHD01', 'ZHD03']);
    const plain = lookup([grammarRow(DEMO_850), grammarRow(own, TENANT)]);
    expect(zhd(plain.at('x12', 'TENANT_850', 1))).toEqual(['ZHD01', 'ZHD02', 'ZHD03']);
  });

  it('WP-324 REQ-GRM-002 a stored tenant grammar that extends its own name and version fails cleanly', () => {
    const self: GrammarDocument = { ...TENANT_850, extends: 'x12/DEMO_850@1' };
    const loop = lookup([grammarRow(DEMO_850), grammarRow(self, TENANT)]);
    const invalid = expect.objectContaining({ code: 'GRAMMAR_INVALID' });
    expect(() => loop.at('x12', 'DEMO_850', 1)).toThrow(invalid);
    expect(() => loop.find('x12', 'DEMO_850')).toThrow(invalid);
    const overlay = (messageType: string, base: string): GrammarDocument => ({
      grammar: 1,
      editype: 'x12',
      messageType,
      version: 1,
      extends: `x12/${base}@1`,
      records: {},
    });
    const cycle = lookup([grammarRow(overlay('A', 'B'), TENANT), grammarRow(overlay('B', 'A'))]);
    expect(() => cycle.at('x12', 'A', 1)).toThrow(invalid);
    expect(() => cycle.at('x12', 'B', 1)).toThrow(invalid);
  });

  it('WP-324 Q-282 a document whose tenant grammar extends itself ends GRAMMAR_INVALID, not a hang', async () => {
    const self: GrammarDocument = { ...ORDERS, extends: 'edifact/ORDERS_D96A@1' };
    const grammars = [...ALL_GRAMMARS.map((g) => grammarRow(g)), grammarRow(self, TENANT)];
    const { file } = await parseFile(
      await parseWorld({ grammars }),
      interchange([ordersMessage('1')]),
    );
    expect(file).toMatchObject({
      status: 'error',
      error: {
        code: 'GRAMMAR_INVALID',
        message: 'Grammar overlay cycle through edifact/ORDERS_D96A@1',
      },
    });
  });

  it('REQ-GRM-002 AC5 parse uses the tenant grammar', async () => {
    const strict = structuredClone(ORDERS);
    const fields = strict.records?.BGM?.fields ?? [];
    const at = fields.findIndex((f) => f.id === '1004');
    fields[at] = { ...(fields[at] as (typeof fields)[number]), max: 2 } as (typeof fields)[number];
    const grammars = [...ALL_GRAMMARS.map((g) => grammarRow(g)), grammarRow(strict, TENANT)];
    const { documents } = await parseFile(
      await parseWorld({ grammars }),
      interchange([ordersMessage('1')]),
    );
    expect(only(documents)).toMatchObject({ status: 'error', error: { code: 'FIELD_INVALID' } });
  });

  it('REQ-GRM-002 AC5 translate and flush use the tenant grammar', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [x12Order('PO-1')]);
    await setConfig(world, ({ grammars }) => ({
      grammars: [...grammars, grammarRow(TENANT_850, TENANT)],
    }));
    const { ids } = await receiveRun(world);
    const { handlers, delivered } = engine(world.deps);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    expect(files[0]?.text).toContain('ZHD*20261221*PO-1~');
  });
});
