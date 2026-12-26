// Legs, editype detection, grammars, partners and errors of the parse step.
import { readFileSync } from 'node:fs';
import type { Editype } from '@spur/domain';
import { MAX_TREE_NODES, scanEdifactEnvelope } from '@spur/edi-core';
import type { GrammarDocument } from '@spur/grammar';
import type { Artifact } from '@spur/ports';
import { fixturesRoot } from '@spur/test-fixtures';
import { describe, expect, it } from 'vitest';
import { MAX_DETAILS_BYTES, readCdxRecord, sniffEditype } from '../../src/index.ts';
import { fileIssues } from '../../src/parse/envelope.ts';
import { events, TENANT } from '../framework/support.ts';
import {
  artifact,
  BUYER,
  bytesOf,
  configure,
  documentsOf,
  grammarRow,
  interchange,
  issuesOf,
  leg,
  ORDERS,
  ordersMessage,
  PARTNERS,
  parseAsOneChunk,
  parseFile,
  parseWorld,
  processFile,
  ROUTE,
  type Setup,
  SUPPLIER,
  X12_SET,
  X12_WHOLE,
} from './support.ts';

const fixture = (path: string): string => readFileSync(`${fixturesRoot()}/${path}`, 'utf8');
const THREE = fixture('edifact/three-orders/input.edi');
const X12 = fixture('x12/demo-canonical/input.x12');
const run = async (input: string | Uint8Array, setup: Setup = {}) =>
  parseFile(await parseWorld(setup), input);
const partnersOf = (d: Artifact | undefined) => [d?.fromPartnerId, d?.toPartnerId];

describe('inbound leg and editype', () => {
  it('section-8 AC9 a leg without an editype detects EDIFACT, X12, XML and JSON', async () => {
    const acme = { leg: { messageType: 'acme_order_v1' } };
    const cases: [string, string, Setup][] = [
      ['edifact', THREE, {}],
      ['x12', X12, {}],
      ['xml', fixture('xml/order-canonical/input.xml'), acme],
      ['json', fixture('json/order-canonical/input.json'), acme],
    ];
    for (const [editype, input, setup] of cases) {
      const { file, documents } = await run(input, setup);
      expect([file.editype, file.status, documents[0]?.editype]).toEqual([editype, 'ok', editype]);
      expect(documents[0]).toMatchObject({ status: 'queued', routeId: ROUTE });
    }
  });

  it('section-8 AC9 sniffEditype skips a byte order mark and white space', () => {
    const sniff = (text: string) => sniffEditype(bytesOf(text));
    expect(['UNA:', 'UNB+', 'ISA*', '<a', '{}', '[]'].map(sniff)).toEqual([
      'edifact',
      'edifact',
      'x12',
      'xml',
      'json',
      'json',
    ]);
    expect(sniff('\uFEFF \r\n\t{')).toBe('json');
    expect(['', 'UN', 'HDR,1', 'isa*'].map(sniff)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.each<[string, string, Setup]>([
    ['no leg serves the channel', THREE, { legs: [] }],
    ['no editype is detected', 'HDR,1', {}],
    ['a non-EDI leg names no message type', '{}', {}],
    ['no grammar fits the envelope', THREE, { grammars: [] }],
    ['the leg names an unknown grammar', THREE, { leg: { messageType: 'NOPE' } }],
    ['the editype has no codec', 'x', { leg: { editype: 'raw', messageType: 'NOPE' } }],
  ])('REQ-ENG-020 the file is CONFIG_INVALID when %s', async (_name, input, setup) => {
    const { failed, file, documents } = await run(input, setup);
    expect(failed).toEqual([]);
    expect(file).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
    expect(documents).toEqual([]);
  });

  it('section-8 CR-043 sniffEditype knows TRADACOMS, IDoc and xlsx, never template', () => {
    const sniff = (input: string | Uint8Array) => sniffEditype(bytesOf(input));
    expect(sniff("STX=ANA:1+5000000000000:SENDER'")).toBe('tradacoms');
    expect(sniff('EDI_DC40  800000000000000123456')).toBe('idoc');
    expect(sniff(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))).toBe('xlsx');
    expect(sniff('\uFEFF\r\nSTX=ANA:1')).toBe('tradacoms');
    // Near misses stay undetected; EDI_DC40 and the zip signature count only at offset 0.
    const misses = ['stx=', 'STX+', 'EDI_DC', 'EDI_DC4', 'PK', 'PK\u0005\u0006', ' EDI_DC40'];
    expect(misses.map(sniff)).toEqual(misses.map(() => undefined));
    expect(sniff(new Uint8Array([0x0a, 0x50, 0x4b, 0x03, 0x04]))).toBeUndefined();
    const templateLike = ['{{#each LIN}}', 'Order {{HDR/orderNumber}}', 'Dear customer'];
    expect(templateLike.map(sniff)).not.toContain('template');
  });

  it.each([
    ['tradacoms', "STX=ANA:1+SENDER+RECEIVER+261226:120000+1'"],
    ['idoc', 'EDI_DC40  800000000000000123456'],
    ['xlsx', 'PK\u0003\u0004'],
    ['template', 'Order PO-1'],
  ])(
    'section-8 CR-043 a %s leg without a codec ends the file CONFIG_INVALID naming the editype',
    async (editype, input) => {
      const { failed, file, documents } = await run(input, {
        leg: { editype: editype as Editype, messageType: 'ZZ' },
      });
      expect(failed).toEqual([]);
      expect(file).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
      expect(file.error?.message).toContain(editype);
      expect(documents).toEqual([]);
    },
  );

  it('section-8 CR-043 a sniffed TRADACOMS file without a codec is CONFIG_INVALID naming tradacoms', async () => {
    const { file, documents } = await run("STX=ANA:1+SENDER+RECEIVER+261226:120000+1'", {
      leg: { messageType: 'ZZ' },
    });
    expect(file).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
    expect(file.error?.message).toContain('tradacoms');
    expect(documents).toEqual([]);
  });

  it('REQ-ENG-020 the leg with the lowest seq wins', async () => {
    const legs = [leg({ seq: 2, editype: 'csv' }), leg({ seq: 1, editype: 'edifact' })];
    expect((await run(THREE, { legs })).file.editype).toBe('edifact');
  });
});

describe('grammars', () => {
  const named = (doc: GrammarDocument, over: Partial<GrammarDocument>): GrammarDocument => ({
    ...doc,
    ...over,
  });
  const messageType = async (input: string, setup: Setup) => {
    const { file, documents } = await run(input, setup);
    return file.error?.code ?? documents[0]?.messageType;
  };

  it('REQ-GRM-002 a tenant grammar goes before a shared one of the same name', async () => {
    const relaxed = named(ORDERS, { version: 2, extends: 'edifact/ORDERS_D96A@1' });
    const overlay = {
      ...relaxed,
      structure: [{ record: 'UNH', min: 1, max: 1 }],
      syntax: { strictness: { unknownRecord: 'warn' } },
    } as GrammarDocument;
    const shared = named(ORDERS, { version: 3 });
    const grammars = [grammarRow(ORDERS), grammarRow(shared), grammarRow(overlay, TENANT)];
    const { documents } = await run(interchange([ordersMessage('1').replace('UNS+S', 'XXX+S')]), {
      grammars,
    });
    expect(documents[0]?.status).toBe('queued');
  });

  it('REQ-GRM-008 X12 grammars are found by transaction set id, and by version when several fit', async () => {
    const v4 = named(X12_SET, {
      messageType: 'OLD',
      syntax: { ...X12_SET.syntax, x12Version: '00401' },
    });
    const both = [grammarRow(X12_SET), grammarRow(v4)];
    expect(await messageType(X12, { grammars: both })).toBe('ZZ_DEMO_SET');
    expect(await messageType(X12.replace('*005010~', '*004010~'), { grammars: both })).toBe('OLD');
    expect(await messageType(X12.replace('*005010~', '*003010~'), { grammars: both })).toBe(
      'CONFIG_INVALID',
    );
    const { transactionSetId: _id, ...syntax } = X12_SET.syntax ?? {};
    const byName = [grammarRow(named(X12_SET, { messageType: 'ZZ1', syntax }))];
    expect(await messageType(X12, { grammars: byName })).toBe('ZZ1');
    expect(await messageType(X12, { grammars: [] })).toBe('CONFIG_INVALID');
  });

  it('REQ-GRM-007 an EDIFACT grammar may be named after the message type alone', async () => {
    const grammars = [grammarRow(named(ORDERS, { messageType: 'ORDERS' }))];
    expect(await messageType(THREE, { grammars })).toBe('ORDERS');
  });
});

describe('partners', () => {
  it('REQ-PRT-001 AC7 sender and receiver resolve from UNB', async () => {
    const { documents } = await run(THREE);
    expect(documents.map(partnersOf)).toEqual(Array(3).fill([BUYER, SUPPLIER]));
    const test = interchange([ordersMessage('1')]).replace("+IC1'UNH", "+IC1++++++1'UNH");
    expect((await run(test)).documents[0]?.test).toBe(true);
  });

  it('REQ-PRT-001 AC7 sender and receiver resolve from ISA, then from GS', async () => {
    const fromIsa = (await run(X12)).documents[0];
    expect(partnersOf(fromIsa)).toEqual([BUYER, SUPPLIER]);
    expect(fromIsa?.test).toBe(true);
    const x12 = (value: string) => [{ standard: 'x12', qualifier: '', value }];
    const [buyer, supplier] = PARTNERS.map((p, i) => ({
      ...p,
      identifiers: x12(i === 0 ? 'DEMOAPP' : 'PARTNERAPP'),
    }));
    for (const grammar of [X12_WHOLE, X12_SET]) {
      const { documents } = await run(X12, {
        grammars: [grammarRow(grammar)],
        partners: [buyer, supplier] as typeof PARTNERS,
      });
      expect(partnersOf(documents[0])).toEqual([BUYER, SUPPLIER]);
    }
  });

  it('REQ-PRT-001 AC7 an unknown identifier follows the policy of the leg', async () => {
    const [buyer] = PARTNERS as [(typeof PARTNERS)[0]];
    const refused = await run(THREE, { partners: [buyer] });
    expect(refused.file).toMatchObject({
      status: 'error',
      error: { code: 'PARTNER_UNKNOWN', details: { role: 'receiver', elements: ['UNB S003'] } },
    });
    expect(JSON.stringify(refused.file.error)).not.toContain('SPURSUPPLIER');
    const accepted = await run(THREE, {
      partners: [buyer],
      leg: { unknownPartnerPolicy: 'accept' },
    });
    expect(accepted.documents.map(partnersOf)).toEqual(Array(3).fill([BUYER, undefined]));
  });

  it('REQ-PRT-001 Q-266 a file retried after the partner was added parses', async () => {
    const world = await parseWorld({ partners: [] });
    const { file } = await parseFile(world, THREE);
    await configure(world);
    await world.adapters.tracking.transitionStatus(TENANT, file.id, {
      from: 'error',
      to: 'queued',
      runId: '01900000-0000-7000-8000-0000000000aa',
    });
    await processFile(world, file.id);
    expect((await documentsOf(world, file.id)).map(partnersOf)[0]).toEqual([BUYER, SUPPLIER]);
  });

  it('REQ-PRT-002 AC7 CSV input takes the fixed partners of the leg', async () => {
    const csv = fixture('csv/order-canonical/input.csv');
    const base = { editype: 'csv', messageType: 'acme_order_v1' } as const;
    const fixed = { fixedFromPartnerId: BUYER, fixedToPartnerId: SUPPLIER };
    expect((await run(csv, { leg: { ...base, ...fixed } })).documents.map(partnersOf)).toEqual([
      [BUYER, SUPPLIER],
    ]);
    expect((await run(csv, { leg: base })).documents.map(partnersOf)).toEqual([
      [undefined, undefined],
    ]);
  });
});

describe('errors', () => {
  const good = ordersMessage('1');
  const second = (change: (message: string) => string) =>
    run(interchange([good, change(ordersMessage('2'))]));

  it.each<[string, string, (m: string) => string, object]>([
    ['syntax error', 'PARSE_SYNTAX', (m) => m.replace("UNS+S'", "UNS+S'A+1'"), { segment: 9 }],
    [
      'structure error',
      'PARSE_STRUCTURE',
      (m) => m.replace("UNS+S'", "XXX+S'"),
      { path: expect.stringContaining('XXX[1]'), recordId: 'XXX', segment: 8 },
    ],
    [
      'invalid field',
      'FIELD_INVALID',
      (m) => m.replace('QTY+21:1', 'QTY+21:abc'),
      { path: 'SG25[1]/QTY[1]', field: 'C186.6060', segment: 7 },
    ],
    [
      'wrong segment count',
      'ENVELOPE_INVALID',
      (m) => m.replace('UNT+9', 'UNT+8'),
      { path: 'UNT[1]', segment: 9 },
    ],
  ])(
    'REQ-GRM-004 AC8 a %s fails its document alone, with the code and an issue path',
    async (_name, code, change, at) => {
      const { file, documents } = await second(change);
      expect(file.status).toBe('ok');
      expect(documents[0]?.status).toBe('queued');
      expect(documents[1]).toMatchObject({ stage: 'parsed', status: 'error', error: { code } });
      const issues = issuesOf(documents[1]);
      expect(issues).toContainEqual(expect.objectContaining({ code, ...at }));
    },
  );

  it('REQ-GRM-004 AC8 offsets count from the start of the document, and the document gets an error event', async () => {
    const world = await parseWorld();
    const bad = ordersMessage('2').replace("UNS+S'", "XXX+S'");
    const { documents } = await parseFile(world, interchange([good, bad]));
    const [issue] = issuesOf(documents[1]);
    expect(issue?.offset).toBe(bad.indexOf('XXX'));
    expect(await events(world, documents[1]?.id as string)).toMatchObject([
      { level: 'error', code: 'PARSE_STRUCTURE' },
    ]);
    expect(world.metrics).toContainEqual(
      expect.objectContaining({ Errors: 1, Code: 'PARSE_STRUCTURE' }),
    );
  });

  it.each<[string, string]>([
    ['UNZ count', fixture('edifact/count-unz-wrong/input.edi')],
    ['missing UNZ', fixture('edifact/missing-unz/input.edi')],
    ['missing UNT', interchange([good.replace(/UNT.*$/, '')])],
    ['segment between messages', interchange([good, `BGM+1'${good}`])],
    ['message after the UNZ', `${interchange([good])}${ordersMessage('2')}`],
    ['bare message', good],
    ['IEA count', fixture('x12/count-iea-wrong/input.x12')],
    ['missing X12 trailers', fixture('x12/trailers-missing/input.x12')],
    ['short ISA', fixture('x12/isa-short/input.x12')],
  ])('REQ-GRM-007 REQ-GRM-008 AC8 a broken envelope (%s) fails the file', async (_name, input) => {
    const { file, documents } = await run(
      input,
      input === good ? { leg: { editype: 'edifact' } } : {},
    );
    expect(file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
    const [issue] = issuesOf(file);
    expect(issue?.offset).toBeTypeOf('number');
    expect(documents).toEqual([]);
  });

  const x12File = (lines: number, change: (text: string) => string = (t) => t): string => {
    const [isa, gs] = X12.split('~');
    const set = (n: string) =>
      `ST*ZZ1*${n}~ZHD*DEMO-1*20261221~${'ZLN*1*SKU:ACME-1*3~'.repeat(lines)}ZTT*${lines}~SE*${lines + 4}*${n}~`;
    const control = (tag: string, n: number): string => tag.split('*')[n]?.trim() ?? '';
    const trailers = `GE*150*${control(gs ?? '', 6)}~IEA*1*${control(isa ?? '', 13)}~`;
    const sets = Array.from({ length: 150 }, (_, i) => set(`${i + 1}`.padStart(4, '0'))).join('');
    return change(`${isa}~${gs}~${sets}${trailers}`);
  };

  it.each<[string, string, RegExp, string]>([
    ['IEA count', 'IEA', /IEA\*1\*/, 'IEA*7*'],
    ['IEA control number', 'IEA', /IEA\*1\*\d+/, 'IEA*1*999'],
    ['GE count', 'GE', /GE\*150\*/, 'GE*149*'],
    ['GE control number', 'GE', /GE\*150\*\d+/, 'GE*150*999'],
    ['segment outside a set', 'ZTT', /GE\*150\*/, 'ZTT*1~GE*150*'],
  ])(
    'REQ-GRM-008 AC8 a wrong X12 envelope past the node cap (%s) fails the file',
    async (_name, recordId, from, to) => {
      const lines = 7_500;
      expect(150 * lines).toBeGreaterThan(MAX_TREE_NODES);
      const input = x12File(lines, (text) => text.replace(from, to));
      const world = await parseWorld({ grammars: [grammarRow(X12_SET)] });
      const { file, documents } = await parseAsOneChunk(world, input);
      expect(file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
      expect(issuesOf(file)).toEqual([
        expect.objectContaining({
          recordId,
          offset: input.lastIndexOf(`${recordId}*`),
          segment: input.slice(0, input.lastIndexOf(`${recordId}*`)).split('~').length,
        }),
      ]);
      expect(documents).toEqual([]);
    },
    60_000,
  );

  it('REQ-GRM-008 AC8 the X12 file those cases break is sound', async () => {
    const { file, documents } = await run(x12File(1), { grammars: [grammarRow(X12_SET)] });
    expect(file.status).toBe('ok');
    expect(documents.map((d) => d.error)).toEqual(Array(150).fill(undefined));
  });

  // The codecs fold the issues after the first 1,000 into one summary.
  const noisy = good.replace("UNS+S'", `${"A+1'".repeat(1_500)}UNS+S'`);

  it('REQ-GRM-007 AC8 a wrong UNZ count fails the file behind 1,500 errors of a document', async () => {
    const input = interchange([good, noisy, good]);
    const sound = await run(input);
    expect(sound.file.status).toBe('ok');
    expect(sound.documents.map((d) => d.status)).toEqual(['queued', 'error', 'queued']);

    const wrong = input.replace('UNZ+3', 'UNZ+4');
    const { file, documents } = await run(wrong);
    expect(file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
    expect(issuesOf(file)).toEqual([
      expect.objectContaining({ recordId: 'UNZ', offset: wrong.indexOf('UNZ') }),
    ]);
    expect(documents).toEqual([]);
  });

  it('REQ-GRM-007 AC8 the envelope check of 60,000 small messages stays within the codec limits', () => {
    const messages = Array.from({ length: 60_000 }, (_, i) => ordersMessage(`${i + 1}`));
    const input = bytesOf(interchange(messages));
    expect(fileIssues(input, 'edifact', scanEdifactEnvelope(input))).toEqual([]);
  }, 60_000);

  it('REQ-GRM-007 AC8 file errors name the segment and offset in the file, not counting released terminators', async () => {
    const first = ordersMessage('1').replace('ITEM', "IT??EM?'X");
    const input = interchange([first, `\r\n${good}??'`]);
    const { file } = await run(input);
    // UNB, twice nine segments, then the unreadable one.
    expect(issuesOf(file)).toEqual([
      expect.objectContaining({
        code: 'PARSE_SYNTAX',
        segment: 20,
        offset: input.indexOf("??'UNZ"),
        message: expect.stringContaining('Segment 20 '),
      }),
    ]);
  });

  it.each<[string, string, (text: string) => Buffer]>([
    [
      'UCS-4',
      'UNOY',
      (text) => Buffer.concat([...text].map((c) => Buffer.from([0, 0, 0, c.charCodeAt(0)]))),
    ],
    [
      'separators outside ASCII',
      'UNOC',
      (text) => Buffer.from(`UNA:§.? '${text.replaceAll('+', '§')}`, 'latin1'),
    ],
  ])('REQ-GRM-007 AC8 the envelope check reads %s', async (_name, id, encoded) => {
    const input = interchange([good, noisy]).replace('UNOC', id);
    const setup: Setup = { leg: { editype: 'edifact' } };
    const { file, documents } = await run(encoded(input), setup);
    expect(file.status).toBe('ok');
    expect(documents.map((d) => d.status)).toEqual(['queued', 'error']);
    const wrong = await run(encoded(input.replace('UNZ+2', 'UNZ+3')), setup);
    expect(wrong.file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
  });

  it('REQ-GRM-008 AC8 a wrong SE count fails its transaction set alone', async () => {
    const two = fixture('x12/demo-two-groups-three-sets/input.x12').replace(
      'SE*6*0002',
      'SE*7*0002',
    );
    const { file, documents } = await run(two, { grammars: [grammarRow(X12_SET)] });
    expect(file.status).toBe('ok');
    expect(documents.map((d) => d.error?.code)).toEqual([undefined, 'ENVELOPE_INVALID', undefined]);
  });

  it('REQ-GRM-004 AC8 unreadable text between messages fails the file', async () => {
    const { file } = await run(interchange([good, `??'${good}`]).replace('UNZ+2', 'UNZ+2'));
    expect(file).toMatchObject({ status: 'error', error: { code: 'PARSE_SYNTAX' } });
  });

  it('REQ-TRK-004 details over 4 KB go to the blob store with a pointer', async () => {
    const world = await parseWorld();
    const bad = ordersMessage('1', 60).replaceAll('QTY+21:1', 'QTY+21:abc');
    const { file, documents } = await parseFile(world, interchange([bad]));
    const details = documents[0]?.error?.details as {
      issueCount: number;
      issues: unknown[];
      ref: { key: string; offset: number; length: number };
    };
    expect(details).toMatchObject({ issueCount: 60, issues: [{ code: 'FIELD_INVALID' }] });
    expect(JSON.stringify(details).length).toBeLessThan(MAX_DETAILS_BYTES);
    expect(details.ref.key).toMatch(new RegExp(`/${file.id}/0\\.issues-[0-9a-f]{16}\\.cdx$`));
    const stored = (await readCdxRecord(world.adapters.blobs, details.ref)) as {
      issues: unknown[];
    };
    expect(stored.issues).toHaveLength(60);

    const broken = await parseFile(world, interchange([good]) + "BGM+1'".repeat(60));
    const ref = broken.file.error?.details?.ref as typeof details.ref;
    expect(
      ((await readCdxRecord(world.adapters.blobs, ref)) as { issues: unknown[] }).issues.length,
    ).toBeGreaterThan(50);
    expect((await artifact(world, broken.file.id)).status).toBe('error');
  });
});
