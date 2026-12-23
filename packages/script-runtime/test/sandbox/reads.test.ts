import { readFileSync } from 'node:fs';
import type { ScriptSession } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, scriptInput } from '@spur/ports/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import { parseTrackedReads, type ReadReport } from '../../src/sandbox/messages.ts';
import { readRecorder, trackReads } from '../../src/sandbox/reads.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-205 part 2: read tracking is a test-bench-only option of a run (AC11). It crosses back in
// the prelude's JSON result, is checked with Zod, and never changes the run's result.

const repo = new URL('../../../../', import.meta.url);
const ORDERS_TREE = (
  JSON.parse(
    readFileSync(
      new URL('packages/test-fixtures/edifact/orders-default/expected-tree.json', repo),
      'utf8',
    ),
  ) as { documents: unknown[] }
).documents[0];

const MAPPING = `import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', { orderNumber: inn.require('BGM', '1004') });
    for (const sg of inn.all('SG25')) sg.one('QTY[C186.6063=21]')?.get('C186.6060');
    inn.value('BGM', 'C002[2].1131');
    out.one('header')?.get('orderNumber');
    return out;
  },
});
`;

const sessions: ScriptSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});
async function open() {
  const session = await createQuickJsRuntime().open(DEFAULT_SCRIPT_LIMITS);
  sessions.push(session);
  return session;
}
const input = () =>
  scriptInput({ document: { editype: 'edifact', messageType: 'ORDERS_D96A', tree: ORDERS_TREE } });

describe('WP-205 read tracking in the sandbox', () => {
  it('section-14 AC11 a marked host receives the input reads by structure path; the result is unchanged', async () => {
    const session = await open();
    const bundle = await compileBundle(MAPPING);
    const plain = await session.run(bundle, input(), fakeScriptHost());
    const reports: ReadReport[] = [];
    const host = trackReads(fakeScriptHost(), (r) => reports.push(r));
    const tracked = await session.run(bundle, input(), host);
    expect(tracked).toEqual(plain);
    expect(reports).toEqual([
      {
        reads: [
          ['BGM', '1004'],
          ['SG25/QTY', 'C186.6063'],
          ['SG25/QTY', 'C186.6060'],
          ['BGM', 'C002.1131'],
        ],
        complete: true,
      },
    ]);
  });

  it('section-14 AC11 an unmarked host has no recorder; a run that throws records nothing', async () => {
    expect(readRecorder(fakeScriptHost())).toBeUndefined();
    const session = await open();
    const reports: ReadReport[] = [];
    const host = trackReads(fakeScriptHost(), (r) => reports.push(r));
    const bundle = await compileBundle(
      MAPPING.replace(
        'const out = ctx.newDoc();',
        "inn.value('BGM', '1004'); throw new Error('x');",
      ),
    );
    const result = await session.run(bundle, input(), host);
    expect(result.outcome.kind).toBe('error');
    expect(reports).toEqual([]);
  });
});

describe('WP-205 tracked reads crossing the bridge', () => {
  it('REQ-CON-003 AC11 valid reads pass; an incomplete list is marked', () => {
    expect(parseTrackedReads({ reads: [['BGM', '1004']] })).toEqual({
      reads: [['BGM', '1004']],
      complete: true,
    });
    expect(parseTrackedReads({ reads: [], incomplete: true })).toEqual({
      reads: [],
      complete: false,
    });
  });

  it('REQ-CON-003 AC11 missing, malformed or oversized reads are dropped, never an error', () => {
    const dropped = { reads: [], complete: false };
    const bad: unknown[] = [
      undefined,
      null,
      'reads',
      { reads: [['BGM']] },
      { reads: [['BGM', '']] },
      { reads: [['BGM', 1004]] },
      { reads: [], extra: 1 },
      { reads: [['x'.repeat(1025), '1004']] },
      { reads: [['BGM', 'x'.repeat(257)]] },
      { reads: Array.from({ length: 4097 }, (_, i) => ['BGM', `F${i}`]) },
    ];
    for (const value of bad) expect(parseTrackedReads(value)).toEqual(dropped);
  });
});
