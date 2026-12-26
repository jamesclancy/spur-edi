// WP-704: IDoc flat files in the parse stage on the memory stack (Q-742, section 9).
import { readFileSync } from 'node:fs';
import { childId, type JobChunk } from '@spur/domain';
import { parseGrammar } from '@spur/grammar';
import type { CompiledPartner } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { MAX_CHUNK_DOCUMENTS, planChunks } from '../../src/index.ts';
import { RUN, TENANT } from '../framework/support.ts';
import {
  BUYER,
  blobText,
  documentsOf,
  grammarRow,
  PARTNERS,
  parseFile,
  parseWorld,
  processFile,
  receive,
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

  it('REQ-PRT-001 AC4 the receiver qualifier is RCVPRT, the sender one SNDPRT', async () => {
    // RCVPRT (column 55) is KU here, SNDPRT stays LS.
    const ku = THREE.replace(/^(EDI_DC40.{46})LS(DEMORCV)/gm, '$1KU$2');
    const typed = partners.map((p) => ({
      ...p,
      identifiers: p.identifiers.map((i) =>
        i.standard === 'idoc' && i.value === 'DEMORCV' ? { ...i, qualifier: 'KU' } : i,
      ),
    }));
    const w = await parseWorld({
      grammars: [grammarRow(parseGrammar(IDOC, 'yaml'))],
      partners: typed,
    });
    const { file, documents } = await parseFile(w, ku);
    expect(file).toMatchObject({ status: 'ok' });
    expect(documents).toHaveLength(3);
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

describe('IDoc chunks (WP-704 review)', () => {
  it('REQ-ENG-008 a chunked IDoc file with a byte order mark gives every IDoc exactly once', async () => {
    const one = golden('one-idoc');
    const count = MAX_CHUNK_DOCUMENTS + 1;
    const idocs = Array.from({ length: count }, (_, i) =>
      one.replaceAll('0000000000000042', String(i + 1).padStart(16, '0')),
    );
    const input = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(idocs.join(''))]);
    const w = await world({ editype: 'idoc' });
    const file = await receive(w, input);
    const chunks = planChunks(input, 'idoc');
    expect(chunks.length).toBeGreaterThan(1);
    // What the receive stage does for a file it cuts (WP-302): one child file artifact per chunk.
    const ids = chunks.map((c) => childId(file.id, 'received', c.index));
    await w.adapters.tracking.writeChildren(
      TENANT,
      file.id,
      chunks.map(({ offset, length }, i) => ({
        id: ids[i] as string,
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: RUN,
        blob: { key: file.blob?.key as string, offset, length },
      })),
    );
    for (const [i, chunk] of chunks.entries()) {
      expect(await processFile(w, ids[i] as string, { chunk: chunk as JobChunk })).toEqual([]);
    }
    const all = (await Promise.all(ids.map((id) => documentsOf(w, id)))).flat();
    expect(all.map((d) => d.controlRef)).toEqual(idocs.map((_, i) => String(i + 1)));
  }, 60_000);
});
