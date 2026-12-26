// WP-704: IDoc flat files in the parse stage on the memory stack (Q-742, section 9).
import { readFileSync } from 'node:fs';
import { parseGrammar } from '@spur/grammar';
import type { CompiledPartner } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  BUYER,
  blobText,
  grammarRow,
  PARTNERS,
  parseFile,
  parseWorld,
  SUPPLIER,
  treeOf,
} from './support.ts';

const golden = (name: string): string =>
  readFileSync(
    new URL(`../../../grammar-packs/golden/idoc/${name}/input.txt`, import.meta.url),
    'utf8',
  );
const THREE = golden('three-idocs');
const IDOC = readFileSync(
  new URL('../../../grammar-packs/samples/idoc/ZZDEMO01.sample.yaml', import.meta.url),
  'utf8',
);

/** BUYER sends as logical system DEMOSND, SUPPLIER receives as DEMORCV. */
const partners: CompiledPartner[] = PARTNERS.map((p) => ({
  ...p,
  identifiers: [
    ...p.identifiers,
    { standard: 'idoc', qualifier: 'LS', value: p.id === BUYER ? 'DEMOSND' : 'DEMORCV' },
  ],
}));

const world = (leg = {}) =>
  parseWorld({ grammars: [grammarRow(parseGrammar(IDOC, 'yaml'))], partners, leg });

describe('IDoc parse (WP-704)', () => {
  it('REQ-ENG-020 Q-742 AC5 a file with three IDocs becomes three document artifacts', async () => {
    const w = await world();
    const { failed, file, documents } = await parseFile(w, THREE);
    expect(failed).toEqual([]);
    expect(file).toMatchObject({ status: 'ok', editype: 'idoc' });
    expect(documents).toHaveLength(3);
    const idocs = THREE.split(/(?=^EDI_DC40)/m);
    expect(await Promise.all(documents.map((d) => blobText(w, d.blob)))).toEqual(idocs);
    expect(documents.map((d) => d.controlRef)).toEqual(['101', '102', '103']);
    expect(documents[1]).toMatchObject({ messageType: 'ZZDEMO01', status: 'queued', test: false });
    const tree = await treeOf(w, documents[2] as (typeof documents)[number]);
    expect(tree.c?.[1]).toEqual({ rec: 'Z1HEAD', f: { ORDNO: 'DEMO-103', ORDDT: '20261221' } });
  });

  it('REQ-PRT-001 REQ-ENV-003 AC4 partners come from SNDPRN with SNDPRT and RCVPRN with RCVPRT', async () => {
    const { documents } = await parseFile(await world(), THREE);
    for (const doc of documents) {
      expect(doc).toMatchObject({ fromPartnerId: BUYER, toPartnerId: SUPPLIER });
    }
  });

  it('REQ-PRT-001 AC4 a partner number under another partner type is PARTNER_UNKNOWN', async () => {
    const other = THREE.replace(/^(EDI_DC40.{180})LS(DEMOSND)/m, '$1KU$2');
    const { file } = await parseFile(await world(), other);
    expect(file).toMatchObject({ status: 'error', error: { code: 'PARTNER_UNKNOWN' } });
  });

  it('Q-742 a file without a control record fails ENVELOPE_INVALID', async () => {
    const data = THREE.split('\n').slice(1).join('\n');
    const { file } = await parseFile(await world({ editype: 'idoc' }), data);
    expect(file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
  });
});
