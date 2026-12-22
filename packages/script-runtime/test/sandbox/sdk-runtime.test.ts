import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { CodecRegistry, jsonCodec, serializeDocument } from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import type { ScriptLimits, ScriptSession } from '@spur/ports';
import {
  DEFAULT_SCRIPT_LIMITS,
  fakeScriptHost,
  mapping,
  RUN_CLOCK,
  scriptInput,
} from '@spur/ports/contract';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import { fixture } from '../helpers.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-203 with the real prelude: the section 10 example (AC8), one crossing each way (AC9),
// determinism across sessions (AC12) and UTC local time (REQ-SCR-009).

const repo = new URL('../../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repo), 'utf8');
const ORDERS_TREE = (
  JSON.parse(read('packages/test-fixtures/edifact/orders-default/expected-tree.json')) as {
    documents: unknown[];
  }
).documents[0];

/**
 * The section 10 example (copied exactly in fixtures/mappings/orders-to-json.ts) without its
 * `orderDate` line, which calls `ctx.fmt.date`. Waiting for WP-204: once `fmt` exists, AC8 runs
 * the example unchanged.
 */
const EXAMPLE = fixture('orders-to-json.ts').replace(/^\s*orderDate: ctx\.fmt\.date\(.*\n/m, '');

const sessions: ScriptSession[] = [];
async function open(limits: Partial<ScriptLimits> = {}) {
  const session = await createQuickJsRuntime().open({ ...DEFAULT_SCRIPT_LIMITS, ...limits });
  sessions.push(session);
  return session;
}
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

const ordersInput = () =>
  scriptInput({ document: { editype: 'edifact', messageType: 'ORDERS_D96A', tree: ORDERS_TREE } });

describe('WP-203 SDK runtime in the sandbox', () => {
  it('AC8 the section 10 example maps the ORDERS golden input to an acme_order_v1 tree', async () => {
    expect(EXAMPLE).not.toContain('ctx.fmt.date(');
    const session = await open();
    const result = await session.run(await compileBundle(EXAMPLE), ordersInput(), fakeScriptHost());
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.businessRef).toBe('PO-7001');
    const line = (lineNumber: string, item: string, quantity: string) => ({
      rec: 'lines',
      f: {},
      c: [{ rec: 'line', f: { lineNumber, item, quantity } }],
    });
    const tree = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        { rec: 'header', f: { orderNumber: 'PO-7001', buyer: { id: 'ACME' } } },
        line('1', 'ITEM-0001', '48.5'),
        line('2', 'ITEM-0002', '12'),
      ],
    };
    expect(result.outputs).toEqual([{ editype: 'json', messageType: 'acme_order_v1', tree }]);
    // The tree is the sample JSON grammar's shape: the JSON codec writes it as the sample's order.
    const grammar = loadGrammar(
      'json/acme_order_v1@1',
      grammarSource([
        parseGrammar(read('packages/grammar-packs/samples/json/acme_order_v1.sample.json'), 'json'),
      ]),
    ).compiled;
    const written = serializeDocument(result.outputs[0]?.tree as never, grammar, {
      registry: new CodecRegistry().register(jsonCodec),
    });
    expect(new TextDecoder().decode(written.bytes)).toBe(
      '{"header":{"orderNumber":"PO-7001","buyer":{"id":"ACME"}},"lines":[' +
        '{"lineNumber":1,"item":"ITEM-0001","quantity":48.5},' +
        '{"lineNumber":2,"item":"ITEM-0002","quantity":12}]}',
    );
  });

  it('AC8 the example fails with the tenant code when a line has no ordered quantity', async () => {
    const tree = structuredClone(ORDERS_TREE) as { c: Array<{ rec: string; c?: unknown[] }> };
    const sg25 = tree.c.filter((n) => n.rec === 'SG25');
    sg25[1]?.c?.splice(1, 1);
    const session = await open();
    const result = await session.run(
      await compileBundle(EXAMPLE),
      scriptInput({ document: { editype: 'edifact', messageType: 'ORDERS_D96A', tree } }),
      fakeScriptHost(),
    );
    expect(result.outcome).toEqual({
      kind: 'fail',
      tenantCode: 'NO_ORDER_QTY',
      message: 'line 2 has no ordered quantity',
    });
    expect(result.outputs).toEqual([]);
  });

  describe('AC9 the input crosses in once and the result comes back once', () => {
    // WP-529: the QuickJS instance lives in the session's worker thread, so the crossings are the
    // messages between the host and the worker. Inside the worker, the input is one string set
    // into the context and the result one string read out of it (worker.ts, invoke).
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    const emitted = vi.spyOn(Worker.prototype, 'emit');
    afterAll(() => {
      posted.mockRestore();
      emitted.mockRestore();
    });

    it('REQ-SCR-005 crossings do not grow with the tree or the number of SDK calls', async () => {
      const busy = mapping(`    const out = ctx.newDoc();
    for (const sg of inn.all('SG25')) {
      const lin = sg.one('LIN');
      out.add('lines').add('line', { item: lin?.get('C212.7140'), qty: sg.one('QTY')?.get('C186.6060') });
    }
    out.set('header', { n: inn.count('SG25/LIN'), po: inn.require('BGM', '1004'), q: inn.decimal('SG25/QTY', 'C186.6060') });
    ctx.emit(out);
    return [out, ctx.newDoc()];`);
      const runs = [];
      for (const lines of [1, 200]) {
        const tree = structuredClone(ORDERS_TREE) as { c: unknown[] };
        const line = tree.c.find((n) => (n as { rec: string }).rec === 'SG25');
        tree.c.push(...Array.from({ length: lines }, () => structuredClone(line)));
        const input = scriptInput({
          document: { editype: 'edifact', messageType: 'ORDERS_D96A', tree },
        });
        const session = await open();
        const bundle = await compileBundle(busy);
        posted.mockClear();
        emitted.mockClear();
        const result = await session.run(bundle, input, fakeScriptHost());
        expect(result.outcome).toEqual({ kind: 'ok' });
        expect(result.outputs[0]?.tree).toMatchObject({ c: { length: lines + 3 } });
        const sent = posted.mock.calls.map(([message]) => message as { inputJson?: string });
        const received = emitted.mock.calls
          .filter(([event]) => event === 'message')
          .map(([, message]) => message as { type: string; report?: { json?: string } });
        // Exactly one message carries the input document in, and one carries the documents out.
        const inputs = sent.flatMap((m) =>
          m.inputJson?.includes('"document"') ? [m.inputJson] : [],
        );
        expect(inputs).toHaveLength(1);
        expect(JSON.parse(inputs[0] ?? '')).toMatchObject({ document: input.document });
        const outputs = received.flatMap((m) =>
          m.report?.json === undefined ? [] : [m.report.json],
        );
        expect(outputs).toHaveLength(1);
        expect(JSON.parse(outputs[0] ?? '').emitted).toHaveLength(1);
        runs.push({ sent: sent.length, received: received.length, size: outputs[0]?.length ?? 0 });
      }
      // The same number of crossings for 1 and for 200 order lines; only their size grows.
      const [small, large] = runs;
      expect(large?.sent).toBe(small?.sent);
      expect(large?.received).toBe(small?.received);
      expect(large?.size).toBeGreaterThan((small?.size ?? 0) * 20);
    });
  });

  it('AC12 REQ-SCR-009 the same mapping and input give byte-identical results in two sessions', async () => {
    const bundle = await compileBundle(EXAMPLE);
    const results = [];
    for (let i = 0; i < 2; i++) {
      const session = await open();
      results.push(JSON.stringify(await session.run(bundle, ordersInput(), fakeScriptHost())));
    }
    expect(results[1]).toBe(results[0]);
  });

  describe('REQ-SCR-009 local time is UTC whatever the host time zone', () => {
    const saved = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = 'Asia/Kolkata';
    });
    afterAll(() => {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    });

    it('REQ-SCR-009 local getters, setters, constructor, parse and string forms use UTC', async () => {
      // The host itself is not on UTC.
      expect(new Date(0).getHours()).toBe(5);
      const checks = {
        hours: 'new Date().getHours()',
        offset: 'new Date().getTimezoneOffset()',
        parts:
          '[new Date().getFullYear(), new Date().getMonth(), new Date().getDate(), new Date().getDay(), new Date().getMinutes(), new Date().getSeconds(), new Date().getMilliseconds()].join()',
        string: 'new Date().toString()',
        called: 'Date()',
        date: 'new Date().toDateString()',
        time: 'new Date().toTimeString()',
        locale: 'new Date().toLocaleString()',
        localeDate: 'new Date().toLocaleDateString()',
        localeTime: 'new Date(Date.UTC(2026, 5, 15, 13, 4, 5)).toLocaleTimeString()',
        midnight: 'new Date(Date.UTC(2026, 0, 5, 0, 7, 9)).toLocaleTimeString()',
        components: 'new Date(2026, 0, 2, 3, 4, 5).toISOString()',
        setter:
          '(() => { const d = new Date(0); d.setHours(7, 30); d.setDate(3); return d.toISOString(); })()',
        noZone: "new Date('2026-01-01T10:00:00').toISOString()",
        spaced: "Date.parse('2026-01-01 10:00') === Date.parse('2026-01-01T10:00Z')",
        rfc: "Date.parse('Thu, 01 Jan 2026 10:00:00') === Date.parse('Thu, 01 Jan 2026 10:00:00 GMT')",
        zoned: "new Date('2026-01-01T10:00:00+05:30').toISOString()",
        dateOnly: "new Date('2026-01-01').toISOString()",
        object: "new Date({ toString: () => '2026-01-01T10:00:00' }).toISOString()",
        copy: 'new Date(new Date(5)).getTime()',
        invalid: "[String(new Date(NaN)), new Date('x').getTimezoneOffset()].join()",
        year: '(() => { const d = new Date(NaN); d.setYear(99); return [d.getYear(), d.toISOString()].join(); })()',
        negative: 'new Date(Date.UTC(-100, 0, 1)).toString()',
      };
      const body = `    const out = ctx.newDoc();
    out.add('t', { ${Object.entries(checks)
      .map(([k, v]) => `${k}: String(${v})`)
      .join(', ')} });
    return out;`;
      const session = await open();
      const result = await session.run(
        await compileBundle(mapping(body)),
        scriptInput(),
        fakeScriptHost(),
      );
      expect(result.outcome).toEqual({ kind: 'ok' });
      expect(RUN_CLOCK).toBe('2026-12-22T10:30:00.000Z');
      expect(result.outputs[0]?.tree).toMatchObject({
        c: [
          {
            f: {
              hours: '10',
              offset: '0',
              parts: '2026,11,22,2,30,0,0',
              string: 'Tue Dec 22 2026 10:30:00 GMT+0000',
              called: 'Tue Dec 22 2026 10:30:00 GMT+0000',
              date: 'Tue Dec 22 2026',
              time: '10:30:00 GMT+0000',
              locale: '12/22/2026, 10:30:00 AM',
              localeDate: '12/22/2026',
              localeTime: '01:04:05 PM',
              midnight: '12:07:09 AM',
              components: '2026-01-02T03:04:05.000Z',
              setter: '1970-01-03T07:30:00.000Z',
              noZone: '2026-01-01T10:00:00.000Z',
              spaced: 'true',
              rfc: 'true',
              zoned: '2026-01-01T04:30:00.000Z',
              dateOnly: '2026-01-01T00:00:00.000Z',
              object: '2026-01-01T10:00:00.000Z',
              copy: '5',
              invalid: 'Invalid Date,NaN',
              year: '99,1999-01-01T00:00:00.000Z',
              negative: 'Mon Jan 01 -0100 00:00:00 GMT+0000',
            },
          },
        ],
      });
    });
  });

  // Each check is the parsed instant minus the instant it names, in minutes.
  const PARSE_CHECKS: Record<string, [text: string, utcMs: number]> = {
    est: ['Jan 1 2026 10:00 EST', Date.UTC(2026, 0, 1, 15)],
    edt: ['Jan 1 2026 10:00 EDT', Date.UTC(2026, 0, 1, 14)],
    cst: ['Jan 1 2026 10:00 CST', Date.UTC(2026, 0, 1, 16)],
    mst: ['Jan 1 2026 10:00 MST', Date.UTC(2026, 0, 1, 17)],
    pst: ['Jan 1 2026 10:00 PST', Date.UTC(2026, 0, 1, 18)],
    pdtLower: ['Jan 1 2026 10:00 pdt', Date.UTC(2026, 0, 1, 17)],
    rfcEst: ['Thu, 01 Jan 2026 10:00:00 EST', Date.UTC(2026, 0, 1, 15)],
    cet: ['Jan 1 2026 10:00 CET', Date.UTC(2026, 0, 1, 9)],
    eest: ['Jan 1 2026 10:00 EEST', Date.UTC(2026, 0, 1, 7)],
    gmtComment: ['Jan 1 2026 10:00 GMT (EST)', Date.UTC(2026, 0, 1, 10)],
    gmtOffset: ['Jan 1 2026 10:00 GMT-0230', Date.UTC(2026, 0, 1, 12, 30)],
    offset: ['Jan 1 2026 10:00 am +0530', Date.UTC(2026, 0, 1, 4, 30)],
    isoZ: ['2026-03-08T02:30:00Z', Date.UTC(2026, 2, 8, 2, 30)],
    isoOffset: ['2026-03-08T02:30:00.000+0530', Date.UTC(2026, 2, 7, 21)],
    dstGapIso: ['2026-03-08T02:30:00', Date.UTC(2026, 2, 8, 2, 30)],
    dstGapSpaced: ['2026-03-08 02:30', Date.UTC(2026, 2, 8, 2, 30)],
    dstGapText: ['Mar 8 2026 2:30 AM', Date.UTC(2026, 2, 8, 2, 30)],
    chathamGap: ['2026-09-27T02:50:00', Date.UTC(2026, 8, 27, 2, 50)],
    commentOnly: ['Jan 1 2026 10:00 (EST)', Date.UTC(2026, 0, 1, 10)],
    locale: ['12/22/2026, 10:30:00 AM', Date.UTC(2026, 11, 22, 10, 30)],
    slashDate: ['2026/01/01', Date.UTC(2026, 0, 1)],
    dateOnly: ['2026-01-01', Date.UTC(2026, 0, 1)],
    negativeYear: ['-000100-01-01T10:00', Date.UTC(-100, 0, 1, 10)],
  };

  describe.each(['UTC', 'Asia/Kolkata', 'America/New_York', 'Pacific/Chatham'])(
    'REQ-SCR-009 Date.parse never reads the host time zone (TZ=%s)',
    (zone) => {
      const saved = process.env.TZ;
      beforeAll(() => {
        process.env.TZ = zone;
      });
      afterAll(() => {
        if (saved === undefined) delete process.env.TZ;
        else process.env.TZ = saved;
      });

      it('REQ-SCR-009 named zones keep their own offset and zone-less times parse as UTC', async () => {
        const body = `    const out = ctx.newDoc();
    out.add('t', { ${Object.entries(PARSE_CHECKS)
      .map(
        ([k, [text, utcMs]]) =>
          `${k}: String((Date.parse(${JSON.stringify(text)}) - ${utcMs}) / 60000)`,
      )
      .join(', ')}, invalid: String(Date.parse('Jan 1 2026 10:00 XYZ')) });
    return out;`;
        const session = await open();
        const result = await session.run(
          await compileBundle(mapping(body)),
          scriptInput(),
          fakeScriptHost(),
        );
        expect(result.outcome).toEqual({ kind: 'ok' });
        const zeros = Object.fromEntries(Object.keys(PARSE_CHECKS).map((k) => [k, '0']));
        expect(result.outputs[0]?.tree).toMatchObject({
          c: [{ f: { ...zeros, invalid: 'NaN' } }],
        });
      });
    },
  );
});
