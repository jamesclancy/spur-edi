// WP-314j: unordered merges, optional ignore entries, XML, CSV and fixed-width (CR-037 section
// 14, specs/holdout-format.md "Compare rules"). Synthetic files written from the WP-006 sample
// grammars, never holdout files.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BundleContent, buildBundleArchive } from '@spur/domain';
import { parseGrammar } from '@spur/grammar';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bundleGrammars,
  EDIFACT_PACKS_ENV,
  generatedPackRoots,
  grammarBook,
  packSource,
} from '../src/compare/grammars.ts';
import { type CompareOptions, compareFiles } from '../src/compare/index.ts';
import { FEATURES } from '../src/features.ts';

const b = (text: string) => Buffer.from(text, 'latin1');
const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const sample = (path: string) =>
  readFileSync(new URL(import.meta.resolve(`@spur/grammar-packs/samples/${path}`)), 'utf8');

/** A WP-522 bundle holding the given grammar documents as tenant grammars. */
function bundle(docs: ReturnType<typeof parseGrammar>[]): Uint8Array {
  const empty: BundleContent = {
    partners: [],
    partnerGroups: [],
    envelopeProfiles: [],
    channels: [],
    routes: [],
    rules: [],
    grammars: [],
    mappings: [],
    codeLists: [],
  };
  const grammars = docs.map((d) => ({
    code: `${d.editype}/${d.messageType}/${d.version}`,
    editype: d.editype,
    messageType: d.messageType,
    version: d.version,
    status: 'published',
    extends: null,
    body: d as unknown as Record<string, unknown>,
    checksum: '0'.repeat(64),
  }));
  return buildBundleArchive(
    { ...empty, grammars },
    {
      bundleId: '6f1c2b8e-0d4a-4b7e-9c3f-2a5d8e1f0b7c',
      sourceTenant: 'acme',
      sourceEnv: 'test',
      exportedAt: '2026-12-24T00:00:00.000Z',
      scope: 'all',
    },
  ).bytes;
}

// A tenant copy of each sample under its own message type, so the bundle (not the packs) holds it.
const csvDoc = {
  ...parseGrammar(sample('csv/acme_order_v1.sample.yaml'), 'yaml'),
  messageType: 'tenant_csv',
};
const fixedDoc = {
  ...parseGrammar(sample('fixed/acme_order_v1.sample.yaml'), 'yaml'),
  messageType: 'tenant_fixed',
};
const xmlDoc = {
  ...parseGrammar(sample('xml/acme_order_v1.sample.yaml'), 'yaml'),
  messageType: 'tenant_xml',
};
const book = grammarBook(() => bundle([csvDoc, fixedDoc, xmlDoc]));
const withGrammar = (grammar: string, more: CompareOptions = {}): CompareOptions => ({
  grammar,
  grammars: book,
  ...more,
});

/** One X12 transaction set of an invented type (REQ-GRM-012). */
const set = (st02: string, value: string, extra = '') =>
  `ST*999*${st02}~ZZA*${value}~${extra}SE*${extra === '' ? 3 : 4}*${st02}~`;

function x12(sets: string[], extra = '') {
  return (
    'ISA*00*          *00*          *ZZ*SENDER         *ZZ*RECEIVER       *261221*0930*U*00401*000000001*0*P*>~' +
    `GS*ZZ*SENDER*RECEIVER*20261221*0930*1*X*004010~${sets.join('')}${extra}GE*${sets.length}*1~IEA*1*000000001~`
  );
}

function edifact(messages: string[]) {
  return (
    "UNA:+.? 'UNB+UNOC:3+SENDER:14+RECEIVER:14+261221:0930+REF1'" +
    messages.map((m, i) => `UNH+${i + 1}+ORDERS:D:96A:UN'BGM+220+${m}+9'UNT+3+${i + 1}'`).join('') +
    `UNZ+${messages.length}+REF1'`
  );
}

describe('WP-314j unordered merges (CR-037 section 14)', () => {
  it('AC1 X12 sets differing only in order pass unordered and fail strict', () => {
    const want = x12([set('0001', 'PO-1'), set('0002', 'PO-2'), set('0003', 'PO-3')]);
    const got = x12([set('0001', 'PO-3'), set('0002', 'PO-1'), set('0003', 'PO-2')]);
    expect(compareFiles(b(got), b(want), 'semantic', { order: 'unordered' })).toEqual({
      equal: true,
    });
    expect(compareFiles(b(got), b(want), 'semantic', { order: 'strict' })).toEqual({
      equal: false,
      reason: 'differs (semantic compare at segment ZZA)',
    });
  });

  it('AC1 a set missing from one side fails strict and unordered', () => {
    const want = x12([set('0001', 'PO-1'), set('0002', 'PO-2')]);
    const got = x12([set('0001', 'PO-2')]).replace('GE*1*', 'GE*2*');
    expect(compareFiles(b(got), b(want), 'semantic', { order: 'unordered' })).toEqual({
      equal: false,
      reason: 'differs (unordered compare: a message of group 1 has no match)',
    });
    expect(compareFiles(b(got), b(want), 'semantic').equal).toBe(false);
  });

  it('AC1 unordered still compares envelope segments and counts in place', () => {
    const want = x12([set('0001', 'PO-1'), set('0002', 'PO-2')]);
    const got = want.replace('GE*2*', 'GE*3*');
    expect(compareFiles(b(got), b(want), 'semantic', { order: 'unordered' })).toEqual({
      equal: false,
      reason: 'differs (semantic compare at segment GE)',
    });
  });

  it('AC1 EDIFACT messages of an interchange compare as a multiset', () => {
    const want = edifact(['PO-1', 'PO-2']);
    const got = edifact(['PO-2', 'PO-1']);
    expect(compareFiles(b(got), b(want), 'semantic', { order: 'unordered' }).equal).toBe(true);
    expect(compareFiles(b(got), b(want), 'semantic').equal).toBe(false);
    expect(
      compareFiles(b(edifact(['PO-2', 'PO-3'])), b(want), 'semantic', { order: 'unordered' }).equal,
    ).toBe(false);
  });
});

describe('WP-314j optional ignore entries (CR-037 section 14)', () => {
  const want = x12([set('0001', 'PO-1', 'DTM*002*20261221~')]);
  const got = x12([set('0001', 'PO-1')]);

  it('AC2 an entry with ? passes when the segment is present on one side only', () => {
    expect(compareFiles(b(got), b(want), 'semantic', ['DTM?'])).toEqual({ equal: true });
    expect(compareFiles(b(want), b(got), 'semantic', ['DTM?'])).toEqual({ equal: true });
    expect(compareFiles(b(want), b(want), 'semantic', ['DTM?'])).toEqual({ equal: true });
  });

  it('AC2 the same entry without ? fails', () => {
    expect(compareFiles(b(got), b(want), 'semantic', ['DTM']).equal).toBe(false);
  });

  it('AC2 a wrong segment count is still caught after a ? removal', () => {
    const wrong = want.replace('SE*4*', 'SE*5*');
    expect(compareFiles(b(wrong), b(want), 'semantic', ['DTM?']).equal).toBe(false);
  });

  it('AC2 a field entry with ? passes when the field is absent on one side', () => {
    const a = x12([set('0001', 'PO-1', 'DTM*002~')]);
    expect(compareFiles(b(a), b(want), 'semantic', ['DTM:2?'])).toEqual({ equal: true });
    expect(compareFiles(b(a), b(want), 'semantic', ['DTM:2']).equal).toBe(false);
  });

  it('AC2 optional entries apply to XML and grammar trees too', () => {
    const xa = '<o><h id="1"/><gen>x</gen></o>';
    const xb = '<o><h id="1"/></o>';
    expect(compareFiles(b(xa), b(xb), 'semantic', ['gen?'])).toEqual({ equal: true });
    expect(compareFiles(b(xa), b(xb), 'semantic', ['gen']).equal).toBe(false);
  });
});

describe('WP-314j XML without a grammar (format "Compare rules", xml row)', () => {
  const want =
    '<?xml version="1.0"?>\n<a:Order xmlns:a="urn:x:order">\n  <a:Header id="PO-1" date="2026-12-21"/>\n  <a:Line n="1"><a:Item>W-9</a:Item></a:Line>\n</a:Order>\n';

  it('AC3 attribute order, whitespace between elements and prefixes are ignored', () => {
    const got =
      '<o:Order xmlns:o="urn:x:order"><o:Header date="2026-12-21" id="PO-1"></o:Header><o:Line n="1"><o:Item>W-9</o:Item></o:Line></o:Order>';
    expect(compareFiles(b(got), b(want), 'semantic')).toEqual({ equal: true });
    const defaultNs =
      '<Order xmlns="urn:x:order"><Header id="PO-1" date="2026-12-21"/><Line n="1"><Item><![CDATA[W-9]]></Item></Line></Order>';
    expect(compareFiles(b(defaultNs), b(want), 'semantic')).toEqual({ equal: true });
  });

  it('AC3 a changed namespace URI or text value fails', () => {
    const uri = want.replace('urn:x:order', 'urn:x:other');
    expect(compareFiles(b(uri), b(want), 'semantic')).toEqual({
      equal: false,
      reason: 'differs (semantic compare at element Order)',
    });
    const text = want.replace('W-9', 'W-8');
    expect(compareFiles(b(text), b(want), 'semantic')).toEqual({
      equal: false,
      reason: 'differs (semantic compare at element Item)',
    });
    const attr = want.replace('id="PO-1"', 'id="PO-2"');
    expect(compareFiles(b(attr), b(want), 'semantic').equal).toBe(false);
  });

  it('AC3 children of the root compare as a multiset with unordered', () => {
    const a = '<r><x n="1"/><x n="2"/></r>';
    const c = '<r><x n="2"/><x n="1"/></r>';
    expect(compareFiles(b(a), b(c), 'semantic', { order: 'unordered' })).toEqual({ equal: true });
    expect(compareFiles(b(a), b(c), 'semantic').equal).toBe(false);
    expect(
      compareFiles(b('<r><x n="1"/></r>'), b(c), 'semantic', { order: 'unordered' }).equal,
    ).toBe(false);
  });

  it('AC3 ignore entries drop attributes and elements by local name', () => {
    const got = want.replace('2026-12-21', '2027-01-01');
    expect(compareFiles(b(got), b(want), 'semantic', ['Header:@date'])).toEqual({ equal: true });
    expect(compareFiles(b(got), b(want), 'semantic', ['Order/Header:@date'])).toEqual({
      equal: true,
    });
  });

  it('AC3 a file that is not well-formed is refused or fails', () => {
    expect(compareFiles(b('<a><b></a>'), b(want), 'semantic')).toEqual({
      equal: false,
      reason: 'differs (not well-formed XML)',
    });
    expect(compareFiles(b(want), b('<a>'), 'semantic')).toEqual({
      equal: false,
      reason: 'cannot be compared: the expected file is not well-formed XML',
    });
    expect(compareFiles(b('<a>&bogus;</a>'), b('<a/>'), 'semantic').equal).toBe(false);
    expect(compareFiles(b('<!DOCTYPE a [<!ENTITY x "y">]><a/>'), b('<a/>'), 'semantic').equal).toBe(
      false,
    );
  });
});

describe('WP-314j CSV and fixed with a bundle grammar (CR-037 section 14)', () => {
  const csv =
    'HDR,PO-1,20261221,ACME Buyer|Springfield\nLIN,1,WIDGET-9,4,12.50\nLIN,2,GADGET-1,1,3.00\n';
  const pad = (text: string, n: number) => text.padEnd(n, ' ');
  const hdr = `HDR${pad('PO-1', 10)}20261221${pad('1 Main Street', 35)}${pad('Springfield', 35)} `;
  const lin = (n: string, item: string, qty: string) =>
    `LIN${n.padStart(6, '0')}${pad(item, 12)}${qty.padStart(9, '0')}`;
  const fixed = `${hdr}\n${lin('1', 'WIDGET-9', '4')}\n${lin('2', 'GADGET-1', '1')}\n`;

  it('AC4 two CSV files equal as trees pass and fail on one changed field', () => {
    const opts = withGrammar('csv/tenant_csv/1');
    const quoted = csv.replace('PO-1', '"PO-1"');
    expect(compareFiles(b(quoted), b(csv), 'semantic', opts)).toEqual({ equal: true });
    expect(compareFiles(b(csv.replace('12.50', '12.51')), b(csv), 'semantic', opts)).toEqual({
      equal: false,
      reason: 'differs (semantic compare at record LIN)',
    });
  });

  it('AC4 two fixed-width files equal as trees pass and fail on one changed field', () => {
    const opts = withGrammar('fixed/tenant_fixed/1');
    expect(compareFiles(b(fixed), b(fixed), 'semantic', opts)).toEqual({ equal: true });
    const changed = fixed.replace(lin('2', 'GADGET-1', '1'), lin('2', 'GADGET-1', '2'));
    expect(compareFiles(b(changed), b(fixed), 'semantic', opts)).toEqual({
      equal: false,
      reason: 'differs (semantic compare at record LIN)',
    });
  });

  it('AC4 records compare as a multiset with unordered, and ignore uses section 9 paths', () => {
    const csvOrders =
      'HDR,PO-1,20261221,B|C\nLIN,1,W,4,1.00\nHDR,PO-2,20261221,B|C\nLIN,1,X,1,2.00\n';
    const swapped =
      'HDR,PO-2,20261221,B|C\nLIN,1,X,1,2.00\nHDR,PO-1,20261221,B|C\nLIN,1,W,4,1.00\n';
    const opts = withGrammar('csv/tenant_csv/1');
    expect(
      compareFiles(b(swapped), b(csvOrders), 'semantic', { ...opts, order: 'unordered' }),
    ).toEqual({
      equal: true,
    });
    expect(compareFiles(b(swapped), b(csvOrders), 'semantic', opts).equal).toBe(false);
    const dated = csvOrders.replaceAll('20261221', '20270101');
    expect(
      compareFiles(b(dated), b(csvOrders), 'semantic', {
        ...opts,
        ignore: ['ORDER/HDR:orderDate'],
      }),
    ).toEqual({ equal: true });
    expect(
      compareFiles(b(dated), b(csvOrders), 'semantic', {
        ...opts,
        ignore: ['ORDER[1]/HDR:orderDate'],
      }).equal,
    ).toBe(false);
  });

  it('AC4 XML read with a bundle grammar compares its trees', () => {
    const want =
      '<acme:Order xmlns:acme="urn:example:acme:order:v1"><acme:Header id="PO-1"><acme:Date>2026-12-21</acme:Date></acme:Header><acme:Line number="1"><acme:Item>WIDGET-9</acme:Item><acme:Quantity>4</acme:Quantity></acme:Line></acme:Order>';
    const got = want
      .replaceAll('<acme:', '<z:')
      .replaceAll('</acme:', '</z:')
      .replace('xmlns:acme', 'xmlns:z');
    const opts = withGrammar('xml/tenant_xml/1');
    expect(compareFiles(b(got), b(want), 'semantic', opts)).toEqual({ equal: true });
    expect(compareFiles(b(want.replace('>4<', '>5<')), b(want), 'semantic', opts).equal).toBe(
      false,
    );
  });

  it('AC4 without a grammar, or with one not in the bundle, the compare fails with the named symptom', () => {
    expect(compareFiles(b(csv), b(csv), 'semantic')).toEqual({
      equal: false,
      reason: 'cannot be compared: csv and fixed files need a grammar',
    });
    expect(compareFiles(b(csv), b(csv), 'semantic', withGrammar('csv/unknown_order/1'))).toEqual({
      equal: false,
      reason: 'cannot be compared: grammar csv/unknown_order/1 not in the bundle',
    });
    const noBundle = grammarBook(() => Buffer.from('not a zip'));
    expect(
      compareFiles(b(csv), b(csv), 'semantic', { grammar: 'csv/tenant_csv/1', grammars: noBundle }),
    ).toEqual({
      equal: false,
      reason: 'cannot be compared: grammar csv/tenant_csv/1 not in the bundle',
    });
    expect(bundleGrammars(Buffer.from('not a zip'))).toEqual([]);
  });

  it('AC4 a grammar key resolves to a shared pack when the bundle lacks it', () => {
    const packs = grammarBook(() => undefined);
    const result = compareFiles(b(csv), b(csv), 'semantic', {
      grammar: 'csv/acme_order_v1/1',
      grammars: packs,
    });
    expect(result).toEqual({ equal: true });
  });

  it('Q-1095 a directory grammar key resolves only from a generated pack, which is not shipped', () => {
    const root = mkdtempSync(join(tmpdir(), 'spur-holdout-q1095-'));
    temps.push(root);
    // An invented message grammar standing in for a locally generated D96A pack.
    const invented = parseGrammar(sample('edifact/ORDERS_D96A.sample.yaml'), 'yaml');
    mkdirSync(join(root, 'D96A'));
    writeFileSync(join(root, 'D96A/manifest.json'), '{"format":1,"release":"D96A"}\n');
    writeFileSync(
      join(root, 'D96A/ZZTEST_D96A.json'),
      JSON.stringify({ ...invented, messageType: 'ZZTEST_D96A', title: 'Invented' }),
    );
    const key = 'edifact/ZZTEST_D96A/1';
    expect(grammarBook(() => undefined, packSource([root]))(key).found).toBe(true);
    const none = grammarBook(() => undefined, packSource([join(root, 'absent')]));
    expect(none(key)).toEqual({ found: false, reason: 'missing' });
    // CONTRL and the samples still come from @spur/grammar-packs.
    expect(none('edifact/CONTRL_22/1').found).toBe(true);
    expect(none('edifact/ORDERS_D96A/1').found).toBe(true);
  });

  it('Q-1095 generated packs are looked up in grammar-packs, then SPUR_EDIFACT_PACKS', () => {
    const [own, ...rest] = generatedPackRoots({});
    expect(own?.replaceAll('\\', '/')).toMatch(/grammar-packs\/edifact$/);
    expect(rest).toEqual([]);
    expect(generatedPackRoots({ [EDIFACT_PACKS_ENV]: '' })).toEqual([own]);
    expect(generatedPackRoots({ [EDIFACT_PACKS_ENV]: '/srv/packs' })).toEqual([own, '/srv/packs']);
  });

  it('AC4 a file that does not parse with the grammar fails without quoting it', () => {
    const opts = withGrammar('csv/tenant_csv/1');
    expect(compareFiles(b('BAD,row\n'), b(csv), 'semantic', opts)).toEqual({
      equal: false,
      reason: 'differs (does not parse with grammar csv/tenant_csv/1)',
    });
    expect(compareFiles(b(csv), b('BAD,row\n'), 'semantic', opts)).toEqual({
      equal: false,
      reason: 'cannot be compared: the expected file does not parse with grammar csv/tenant_csv/1',
    });
  });

  it('WP-314j gate entries are switched on', () => {
    expect(FEATURES['outbound order unordered']).toBe(true);
    expect(FEATURES['outbound grammar']).toBe(true);
    expect(FEATURES['optional ignore entries']).toBe(true);
  });
});

describe('WP-314j symptoms never quote content', () => {
  it('AC5 no symptom holds a field value, element text or record content', () => {
    const secret = 'SECRET-VALUE-4711';
    const reasons: string[] = [];
    const add = (r: ReturnType<typeof compareFiles>) => {
      if (!r.equal) reasons.push(r.reason);
    };
    add(compareFiles(b(x12([set('0001', secret)])), b(x12([set('0001', 'PO-1')])), 'semantic'));
    add(
      compareFiles(b(x12([set('0001', secret)])), b(x12([set('0001', 'PO-1')])), 'semantic', {
        order: 'unordered',
      }),
    );
    add(compareFiles(b(`<r><v>${secret}</v></r>`), b('<r><v>x</v></r>'), 'semantic'));
    add(compareFiles(b(`<r a="${secret}"/>`), b('<r a="x"/>'), 'semantic'));
    add(
      compareFiles(b(`<r><${'x'}>${secret}</x></r>`), b('<r><y/></r>'), 'semantic', {
        order: 'unordered',
      }),
    );
    add(compareFiles(b(`<r>${secret}</r>`), b('<r>x</r>'), 'semantic', { order: 'unordered' }));
    const opts = withGrammar('csv/tenant_csv/1');
    const csv = 'HDR,PO-1,20261221,B|C\nLIN,1,W,4,1.00\n';
    add(compareFiles(b(csv.replace('PO-1', secret)), b(csv), 'semantic', opts));
    add(
      compareFiles(b(csv.replace('PO-1', secret)), b(csv), 'semantic', {
        ...opts,
        order: 'unordered',
      }),
    );
    add(compareFiles(b(`${secret}\n`), b(csv), 'semantic', opts));
    // Element names in symptoms come from the expected file, never the produced one.
    add(compareFiles(b(`<r><${secret}x/></r>`), b('<r><y/></r>'), 'semantic'));
    expect(reasons).toHaveLength(10);
    for (const reason of reasons) {
      expect(reason).not.toContain(secret);
      expect(reason).not.toContain('PO-1');
    }
  });
});
