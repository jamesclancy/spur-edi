// WP-703: TRADACOMS documents merged into one transmission (REQ-ENG-040..047, REQ-ENV-003, Q-825).
import type { MergePolicy } from '@spur/domain';
import { tokenizeTradacoms } from '@spur/edi-core';
import type { ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { profile } from '../envelope/support.ts';
import { TENANT } from '../framework/support.ts';
import { BUYER, grammarRow } from '../parse/support.ts';
import {
  BUYER_CODE,
  SUPPLIER_CODE,
  TRADACOMS_SETTINGS,
  type TradacomsSettings,
  WIDGET,
  widgetOut,
} from '../parse/tradacoms-support.ts';
import { publish } from '../translate/support.ts';
import {
  deliveredFiles,
  engine,
  mergeWorld,
  processAll,
  pumpAll,
  receiveRun,
  waitFor,
} from './support.ts';

/** A merging world whose mapping writes `outputs()` per inbound document, with the WIDGET grammar. */
async function world(
  policy: MergePolicy,
  outputs: () => ScriptOutputDocument[],
  settings: TradacomsSettings = TRADACOMS_SETTINGS,
) {
  const w = await mergeWorld(policy, outputs, [profile('p-tradacoms', settings)]);
  const { grammars } = await w.adapters.configSnapshots.current(TENANT);
  await publish(w, { grammars: [...grammars, grammarRow(WIDGET)] });
  return w;
}

const three = () => [widgetOut('A'), widgetOut('B'), widgetOut('C')];

/** Segments of a TRADACOMS transmission, without their terminators. */
const segments = (text: string): string[] => text.split("'").filter((s) => s !== '');

/** The one file a per-run run is merged into. */
async function mergedText(w: Awaited<ReturnType<typeof world>>) {
  const { ids } = await receiveRun(w);
  const { handlers, delivered } = engine(w.deps);
  expect(await processAll(w, ids)).toEqual([]);
  await pumpAll(w, handlers);
  const [file, ...others] = await deliveredFiles(w, delivered);
  expect(others).toEqual([]);
  return { text: file?.text ?? '', artifact: file?.artifact };
}

describe('TRADACOMS merges (WP-703 AC3, AC4)', () => {
  it('REQ-ENG-040 Q-825 WP-703 AC4 per-run documents share one STX with MHD 1..n and END 3', async () => {
    const w = await world({ kind: 'per-run' }, three);
    const { text, artifact } = await mergedText(w);
    // Members come in document id order (the flush's member order), so the WID values are sorted.
    const segs = segments(text);
    const wid = segs.filter((s) => s.startsWith('WID='));
    expect(wid.sort()).toEqual(['WID=A', 'WID=B', 'WID=C']);
    expect(segs.map((s) => (s.startsWith('WID=') ? 'WID=' : s))).toEqual([
      `STX=ANA:1+${SUPPLIER_CODE}:SPUR+${BUYER_CODE}:BUYER CO+261223:100000+1`,
      'MHD=1+WIDGET:1',
      'WID=',
      'MTR=3',
      'MHD=2+WIDGET:1',
      'WID=',
      'MTR=3',
      'MHD=3+WIDGET:1',
      'WID=',
      'MTR=3',
      'END=3',
    ]);
    expect(artifact).toMatchObject({ controlRef: '1', editype: 'tradacoms', toPartnerId: BUYER });
    expect(tokenizeTradacoms(Buffer.from(text), WIDGET).issues).toEqual([]);
  });

  it('REQ-ENG-040 WP-703 AC4 BAT..EOB wrap the messages only when the profile asks for it', async () => {
    const w = await world({ kind: 'per-run' }, three, { ...TRADACOMS_SETTINGS, batches: true });
    const segs = segments((await mergedText(w)).text);
    expect(segs[1]).toBe('BAT=');
    expect(segs.slice(-2)).toEqual(['EOB=', 'END=3']);
    expect(segs.filter((s) => s.startsWith('MHD=')).map((s) => s.slice(4, 5))).toEqual([
      '1',
      '2',
      '3',
    ]);
    expect(
      tokenizeTradacoms(Buffer.from(segs.map((s) => `${s}'`).join('')), WIDGET).issues,
    ).toEqual([]);
  });

  it('REQ-ENG-040 WP-703 AC4 a window collects two runs into one transmission', async () => {
    let n = 0;
    const w = await world({ kind: 'window', windowSeconds: 60 }, () => [widgetOut(`W-${++n}`)]);
    const { handlers, delivered } = engine(w.deps);
    const first = await receiveRun(w);
    await processAll(w, first.ids);
    await waitFor(w, handlers, 30);
    const second = await receiveRun(w);
    await processAll(w, second.ids);
    await waitFor(w, handlers, 40, 10);
    const [file, ...others] = await deliveredFiles(w, delivered);
    expect(others).toEqual([]);
    const segs = segments(file?.text ?? '');
    expect(segs.filter((s) => s.startsWith('WID=')).sort()).toEqual(['WID=W-1', 'WID=W-2']);
    expect(segs.filter((s) => s.startsWith('MHD=')).map((s) => s.slice(4, 5))).toEqual(['1', '2']);
    expect(segs.at(-1)).toBe('END=2');
    expect(segs.filter((s) => s.startsWith('STX='))).toHaveLength(1);
  });

  it('REQ-ENV-003 WP-703 AC3 a merged transmission takes one counter value, wrapping at the limit', async () => {
    const limited = { ...TRADACOMS_SETTINGS, controlNumberLimits: { transmission: 7 } };
    const w = await world({ kind: 'per-run' }, three, limited);
    const key = `ctl:tradacoms:transmission:${BUYER}`;
    await w.adapters.tracking.resetCounter(TENANT, key, 7n);
    const { text, artifact } = await mergedText(w);
    expect(segments(text)[0]?.split('+')[4]).toBe('1');
    expect(artifact?.controlRef).toBe('1');
    expect(await w.adapters.tracking.getCounter(TENANT, key)).toBe(8n);
  });
});
