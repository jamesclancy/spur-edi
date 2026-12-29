// WP-703b: TRADACOMS file groups in merge batches (Q-895 option A point 5, CR-040, REQ-ENV-003,
// REQ-ENG-005). Message types are invented (Q-740).
import { asDocumentJob, type MergePolicy } from '@spur/domain';
import { tokenizeTradacoms } from '@spur/edi-core';
import { grammarSource, loadGrammar } from '@spur/grammar';
import type { MergeMember, ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { mergedOutput, mergeKeyOf } from '../../src/envelope/merge.ts';
import type { Content } from '../../src/envelope/write.ts';
import { writeTradacoms } from '../../src/envelope/write.ts';
import { tradacomsFiles } from '../../src/flush/stage.ts';
import { createQueueHandler, flushStage, LEASE_SECONDS } from '../../src/index.ts';
import { profile } from '../envelope/support.ts';
import { crashAfter, readObject, received, TENANT } from '../framework/support.ts';
import { BUYER, grammarRow, interchange, ordersMessage } from '../parse/support.ts';
import {
  detail,
  FILE_GRAMMARS,
  header,
  readBack,
  TRADACOMS_SETTINGS,
  type TradacomsSettings,
  trailer,
  WIDGET,
} from '../parse/tradacoms-support.ts';
import { publish } from '../translate/support.ts';
import {
  batchFileOf,
  deliveredFiles,
  engine,
  mergeWorld,
  outboundDocuments,
  processAll,
  pumpAll,
  receiveRun,
  waitFor,
} from './support.ts';

const GRAMMARS = [WIDGET, FILE_GRAMMARS.WIDHDR_1, FILE_GRAMMARS.WIDTLR_1, FILE_GRAMMARS.WIDVAT_1];
const WITH_FILE: TradacomsSettings = {
  ...TRADACOMS_SETTINGS,
  file: { header: 'WIDHDR_1', trailers: ['WIDTLR_1'] },
};

/** A merging world whose mapping writes `outputs(n)` for the n-th inbound document it maps. */
async function world(
  policy: MergePolicy,
  outputs: (n: number) => ScriptOutputDocument[],
  settings: TradacomsSettings = WITH_FILE,
) {
  let n = 0;
  const w = await mergeWorld(policy, () => outputs(++n), [profile('p-tradacoms', settings)]);
  const { grammars } = await w.adapters.configSnapshots.current(TENANT);
  await publish(w, { grammars: [...grammars, ...GRAMMARS.map((g) => grammarRow(g))] });
  return w;
}

/** Header, `details` details and trailer of input `n`. */
const file = (n: number, details = 2) => [
  header(`F${n}`),
  ...Array.from({ length: details }, (_, i) => detail(`I${n}-${i + 1}`)),
  trailer(`T${n}`),
];

const segments = (text: string): string[] => text.split("'").filter((s) => s !== '');
const bodies = (text: string): string[] =>
  segments(text).filter((s) => !/^(STX|MHD|MTR|END|BAT|EOB)=/.test(s));
const twoInputs = () => interchange([ordersMessage('1'), ordersMessage('2')]);

describe('TRADACOMS files in merge batches (WP-703b)', () => {
  it('Q-895 REQ-ENV-003 WP-703b AC4 per-run: two inputs give one transmission of two files in source order', async () => {
    const w = await world({ kind: 'per-run' }, (n) => file(n));
    const { ids } = await receiveRun(w, [twoInputs()]);
    const { handlers, delivered } = engine(w.deps);
    expect(await processAll(w, ids)).toEqual([]);
    await pumpAll(w, handlers);
    const [only, ...others] = await deliveredFiles(w, delivered);
    expect(others).toEqual([]);
    const text = only?.text ?? '';
    expect(bodies(text)).toEqual([
      'WHH=F1',
      'WID=I1-1',
      'WID=I1-2',
      'WID=T1',
      'WHH=F2',
      'WID=I2-1',
      'WID=I2-2',
      'WID=T2',
    ]);
    const mhd = segments(text).filter((s) => s.startsWith('MHD='));
    expect(mhd.map((s) => s.split('+')[0])).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `MHD=${n}`),
    );
    expect(segments(text).at(-1)).toBe('END=8');
    expect(segments(text).filter((s) => s.startsWith('STX='))).toHaveLength(1);
    expect(only?.artifact.controlRef).toBe('1');
    const one = ['WIDHDR_1', 'WIDGET_1', 'WIDGET_1', 'WIDTLR_1'];
    expect(await readBack(text)).toEqual([...one, ...one]);
    expect(
      await w.adapters.tracking.getCounter(TENANT, `ctl:tradacoms:transmission:${BUYER}`),
    ).toBe(1n);
  });

  it('REQ-ENG-005 WP-703b AC4 a flush that dies after storing runs again to the same bytes', async () => {
    const w = await world({ kind: 'per-run' }, (n) => file(n));
    const { ids } = await receiveRun(w, [twoInputs()]);
    await processAll(w, ids);
    const jobs: { artifactId: string }[] = [];
    const { handlers } = engine(w.deps);
    await pumpAll(w, {
      ...handlers,
      flush: async (batch) => {
        jobs.push(...batch.map((m) => asDocumentJob(m.job)));
        return [];
      },
    });
    const [job] = jobs as [Parameters<typeof received>[0]];
    const crashed = crashAfter(w, 'blobs.put', 1);
    await createQueueHandler('flush', [flushStage], crashed.deps)([received(job)]);
    const { tracking } = w.adapters;
    const fileId = (job as { artifactId: string }).artifactId;
    const batchFile = await tracking.getArtifact(TENANT, fileId);
    const first = await readObject(w, mergedOutput(batchFile as never).key);
    w.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const leased = await tracking.getArtifact(TENANT, fileId);
    await tracking.transitionStatus(TENANT, fileId, {
      from: 'processing',
      to: 'queued',
      expectVersion: leased?.version ?? 0,
    });
    const after = engine(w.deps);
    expect(await createQueueHandler('flush', [flushStage], w.deps)([received(job)])).toEqual([]);
    await pumpAll(w, after.handlers);
    const [again] = await deliveredFiles(w, after.delivered);
    expect(again?.text).toBe(first);
    expect(bodies(first)).toHaveLength(8);
  });

  it('Q-895 WP-703b AC5 window: files of two runs share one transmission in inbound file order, under one merge key', async () => {
    const w = await world({ kind: 'window', windowSeconds: 60 }, (n) => file(n, 1));
    const { handlers, delivered } = engine(w.deps);
    const first = await receiveRun(w);
    await processAll(w, first.ids);
    await waitFor(w, handlers, 30);
    const second = await receiveRun(w);
    await processAll(w, second.ids);
    await waitFor(w, handlers, 40, 10);
    const [only, ...others] = await deliveredFiles(w, delivered);
    expect(others).toEqual([]);
    expect(bodies(only?.text ?? '')).toEqual([
      'WHH=F1',
      'WID=I1-1',
      'WID=T1',
      'WHH=F2',
      'WID=I2-1',
      'WID=T2',
    ]);
    expect(segments(only?.text ?? '').at(-1)).toBe('END=6');
    expect(await readBack(only?.text ?? '')).toEqual([
      'WIDHDR_1',
      'WIDGET_1',
      'WIDTLR_1',
      'WIDHDR_1',
      'WIDGET_1',
      'WIDTLR_1',
    ]);
    // One batch file holds the header, detail and trailer documents of both runs.
    const docs = [
      ...(await outboundDocuments(w, first.ids[0] ?? '')),
      ...(await outboundDocuments(w, second.ids[0] ?? '')),
    ];
    expect(new Set(docs.map((d) => d.messageType))).toEqual(
      new Set(['WIDHDR_1', 'WIDGET_1', 'WIDTLR_1']),
    );
    const batchFiles = new Set<string>();
    for (const doc of docs) batchFiles.add((await batchFileOf(w, doc.id)).id);
    expect(batchFiles.size).toBe(1);
    const key = (messageType: string) =>
      mergeKeyOf({
        policy: 'window',
        legId: 'leg',
        toPartnerId: BUYER,
        editype: 'tradacoms',
        messageType,
        test: false,
        runId: 'r',
      });
    expect(key('WIDHDR_1')).toBe(key('WIDGET_1'));
    expect(key('WIDTLR_1')).toBe(key('WIDGET_1'));
    // Other editypes keep the message type in their key (AC10).
    const x12 = (messageType: string) =>
      mergeKeyOf({
        policy: 'window',
        legId: 'leg',
        editype: 'x12',
        messageType,
        test: false,
        runId: 'r',
      });
    expect(x12('850')).not.toBe(x12('810'));
  });

  it('CR-040 WP-703b AC6 with maxDocuments 6 two groups of four go into two batches of one group each', async () => {
    const w = await world({ kind: 'per-run', maxDocuments: 6 }, (n) => file(n));
    const { ids } = await receiveRun(w, [twoInputs()]);
    const { handlers, delivered } = engine(w.deps);
    expect(await processAll(w, ids)).toEqual([]);
    await pumpAll(w, handlers);
    const texts = (await deliveredFiles(w, delivered)).map((f) => f.text);
    expect(texts.map((t) => bodies(t).length).sort()).toEqual([4, 4]);
    expect(texts.map((t) => bodies(t)[0]).sort()).toEqual(['WHH=F1', 'WHH=F2']);
    for (const t of texts) expect(segments(t).at(-1)).toBe('END=4');
  });

  it('CR-040 WP-703b AC6 a group of seven over maxDocuments 6 fails each document with FILE_TOO_LARGE', async () => {
    const w = await world({ kind: 'per-run', maxDocuments: 6 }, (n) => file(n, 5));
    const { ids } = await receiveRun(w);
    const { handlers, delivered } = engine(w.deps);
    await processAll(w, ids);
    await pumpAll(w, handlers);
    const docs = await outboundDocuments(w, ids[0] ?? '');
    expect(docs).toHaveLength(7);
    for (const doc of docs) {
      expect(doc).toMatchObject({
        status: 'error',
        error: { code: 'FILE_TOO_LARGE', details: { documents: 7, maxDocuments: 6 } },
      });
    }
    expect(delivered).toEqual([]);
  });

  it('Q-895 WP-703b AC7 an incomplete group joins no batch and takes no number', async () => {
    const w = await world({ kind: 'per-run' }, () => [header('F1'), detail('A')]);
    const { ids } = await receiveRun(w);
    const { handlers, delivered } = engine(w.deps);
    await processAll(w, ids);
    await pumpAll(w, handlers);
    const docs = await outboundDocuments(w, ids[0] ?? '');
    for (const doc of docs) {
      expect(doc).toMatchObject({
        status: 'error',
        error: { code: 'SERIALIZE_INVALID', details: { messageType: 'WIDTLR_1' } },
      });
      expect((await batchFileOf(w, doc.id).catch(() => undefined)) === undefined).toBe(true);
    }
    expect(delivered).toEqual([]);
    expect(
      await w.adapters.tracking.getCounter(TENANT, `ctl:tradacoms:transmission:${BUYER}`),
    ).toBeNull();
  });

  it('Q-887 WP-703b AC11 with batches a two-file transmission has one empty BAT and EOB around every message', async () => {
    const w = await world({ kind: 'per-run' }, (n) => file(n), { ...WITH_FILE, batches: true });
    const { ids } = await receiveRun(w, [twoInputs()]);
    const { handlers, delivered } = engine(w.deps);
    await processAll(w, ids);
    await pumpAll(w, handlers);
    const [only] = await deliveredFiles(w, delivered);
    const segs = segments(only?.text ?? '');
    expect(segs[1]).toBe('BAT=');
    expect(segs.slice(-2)).toEqual(['EOB=', 'END=8']);
    expect(segs.filter((s) => s === 'BAT=' || s === 'EOB=')).toHaveLength(2);
    expect(segs.filter((s) => s.startsWith('MHD='))).toHaveLength(8);
  });
});

describe('TRADACOMS flush order (WP-703b)', () => {
  const compiled = new Map(
    GRAMMARS.map((g) => [
      g.messageType,
      loadGrammar(`tradacoms/${g.messageType}@1`, grammarSource([g])).compiled,
    ]),
  );
  const content = (out: ScriptOutputDocument): Content => ({
    tree: out.tree as Content['tree'],
    grammar: compiled.get(out.messageType) as Content['grammar'],
  });
  const member = (artifactId: string): MergeMember =>
    ({ artifactId, ref: { key: 'k', offset: 0, length: 1 }, size: 1 }) as unknown as MergeMember;
  const fileOf = (group: string, order: number, size: number, createdAt = '2026-12-23') => ({
    group,
    size,
    role: 'detail' as const,
    index: order,
    order,
    sort: { createdAt, fileId: 'f', document: 0 },
  });

  it('WP-703b AC13 a record without group fields is a group of its own after the grouped members, and the file re-reads cleanly', () => {
    const outs = [detail('OLD-B'), detail('G-2'), detail('OLD-A'), detail('G-1')];
    // Old ids that sort before every grouped sort key, so only the group-first rule puts them last.
    const members = [
      member('00000000-0000-5000-8000-00000000000b'),
      member('x'),
      member('00000000-0000-5000-8000-00000000000a'),
      member('y'),
    ];
    const records = [
      { tree: outs[0]?.tree },
      { tree: outs[1]?.tree, file: fileOf('g', 1, 2) },
      { tree: outs[2]?.tree },
      { tree: outs[3]?.tree, file: fileOf('g', 0, 2) },
    ] as never;
    const ordered = tradacomsFiles(members, records, outs.map(content));
    if (!Array.isArray(ordered)) throw new Error('refused');
    const written = writeTradacoms(ordered, TRADACOMS_SETTINGS, '1', { at: new Date(0) });
    const text = Buffer.from(written.bytes).toString('latin1');
    expect(bodies(text)).toEqual(['WID=G-1', 'WID=G-2', 'WID=OLD-A', 'WID=OLD-B']);
    expect(tokenizeTradacoms(Buffer.from(text), WIDGET).issues).toEqual([]);
  });

  it('Q-905 WP-703b a group with fewer members in the batch than it has is refused', () => {
    const records = [{ tree: detail('A').tree, file: fileOf('g', 0, 2) }] as never;
    const result = tradacomsFiles([member('a')], records, [content(detail('A'))]);
    expect(result).toMatchObject({ issues: [{ code: 'SERIALIZE_INVALID' }] });
  });

  it('Q-895 WP-703b files are ordered by inbound file creation time before their group', () => {
    const outs = [detail('LATE'), detail('EARLY')];
    const records = [
      { tree: outs[0]?.tree, file: fileOf('a', 0, 1, '2026-12-24') },
      { tree: outs[1]?.tree, file: fileOf('b', 0, 1, '2026-12-23') },
    ] as never;
    const ordered = tradacomsFiles([member('1'), member('2')], records, outs.map(content));
    expect(Array.isArray(ordered) && ordered.map((c) => c.tree.c?.[1]?.f.code)).toEqual([
      'EARLY',
      'LATE',
    ]);
  });
});
