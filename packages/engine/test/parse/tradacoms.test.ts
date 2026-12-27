// WP-703: TRADACOMS files in the parse stage on the memory stack (Q-741, Q-825, section 9).
import { childId, type JobChunk } from '@spur/domain';
import type { CompiledPartner, ControlNumberKey } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { MAX_CHUNK_DOCUMENTS, planChunks } from '../../src/index.ts';
import { events, RUN, TENANT, type World } from '../framework/support.ts';
import {
  BUYER,
  blobText,
  documentsOf,
  grammarRow,
  parseFile,
  parseWorld,
  processFile,
  receive,
  type Setup,
  SUPPLIER,
  treeOf,
} from './support.ts';
import { THREE, TRADACOMS_PARTNERS, transmission, WIDGET, widget } from './tradacoms-support.ts';

const world = (
  over: Setup & { policy?: 'warn' | 'error'; partners?: CompiledPartner[] } = {},
): Promise<World> => {
  const { policy, partners = TRADACOMS_PARTNERS, ...setup } = over;
  return parseWorld({
    grammars: [grammarRow(WIDGET)],
    partners: partners.map((p) => ({
      ...p,
      attributes: policy === undefined ? p.attributes : { duplicateControlNumberPolicy: policy },
    })),
    ...setup,
  });
};

const ownerOf = async (w: World, value: string): Promise<string | undefined> => {
  const key: ControlNumberKey = {
    partnerId: BUYER,
    standard: 'tradacoms',
    level: 'interchange',
    direction: 'in',
    value,
  };
  return (await w.adapters.tracking.getControlNumber(TENANT, key))?.artifactId;
};

describe('TRADACOMS parse (WP-703)', () => {
  it('REQ-PRT-001 Q-741 WP-703 AC1 three messages become three documents with resolved partners', async () => {
    const w = await world();
    const { failed, file, documents } = await parseFile(w, THREE);
    expect(failed).toEqual([]);
    expect(file).toMatchObject({ status: 'ok', editype: 'tradacoms' });
    expect(documents).toHaveLength(3);
    expect(await Promise.all(documents.map((d) => blobText(w, d.blob)))).toEqual([
      widget(1),
      widget(2),
      widget(3),
    ]);
    for (const doc of documents) {
      expect(doc).toMatchObject({
        fromPartnerId: BUYER,
        toPartnerId: SUPPLIER,
        messageType: 'WIDGET_1',
        test: false,
      });
    }
    // The MHD message reference is the document's reference.
    expect(documents.map((d) => d.controlRef)).toEqual(['1', '2', '3']);
    const tree = await treeOf(w, documents[1] as (typeof documents)[number]);
    expect(tree.c?.[1]).toEqual({ rec: 'WID', f: { code: 'W-2', qty: '2' } });
  });

  it('REQ-ENG-020 WP-703 AC1 the leg is auto-detected from STX= and a line break after each segment is skipped', async () => {
    const lines = THREE.replaceAll("'", "'\r\n");
    const { file, documents } = await parseFile(await world(), lines);
    expect(file).toMatchObject({ status: 'ok', editype: 'tradacoms' });
    expect(documents.map((d) => d.controlRef)).toEqual(['1', '2', '3']);
  });

  it('REQ-ENV-004 WP-703 AC2 the transmission reference is recorded under the sender', async () => {
    const w = await world();
    const { file } = await parseFile(w, THREE);
    expect(await ownerOf(w, 'TX0001')).toBe(file.id);
    // MHD references run 1..n in every transmission (Q-825), so they are not control numbers.
    const message = { partnerId: BUYER, standard: 'tradacoms', direction: 'in' } as const;
    const found = await w.adapters.tracking.getControlNumber(TENANT, {
      ...message,
      level: 'message',
      value: 'TX0001/1',
    });
    expect(found).toBeNull();
  });

  it('REQ-ENV-004 WP-703 AC2 a repeated transmission reference under policy warn is a warning', async () => {
    const w = await world({ policy: 'warn' });
    const first = await parseFile(w, THREE);
    const again = await parseFile(w, transmission([widget(1, 'OTHER')]));
    expect(again.file.status).toBe('ok');
    expect(again.documents).toHaveLength(1);
    const warned = (await events(w, again.file.id)).filter(
      (e) => e.code === 'DUPLICATE_CONTROL_NUMBER',
    );
    expect(warned).toMatchObject([
      {
        data: { repeats: [{ level: 'interchange', value: 'TX0001', firstFileId: first.file.id }] },
      },
    ]);
  });

  it('REQ-ENV-004 WP-703 AC2 a repeated transmission reference under policy error fails the file', async () => {
    const w = await world({ policy: 'error' });
    await parseFile(w, THREE);
    const again = await parseFile(w, transmission([widget(1, 'OTHER')]));
    expect(again.file).toMatchObject({
      status: 'error',
      error: { code: 'DUPLICATE_CONTROL_NUMBER' },
    });
    const fresh = await parseFile(w, transmission([widget(1)], 'TX0002'));
    expect(fresh.file.status).toBe('ok');
  });

  it('REQ-PRT-001 WP-703 AC6 an unknown STX sender under policy error is PARTNER_UNKNOWN', async () => {
    const { file, documents } = await parseFile(
      await world(),
      transmission([widget(1)], 'TX0001', '5000000000000'),
    );
    expect(file).toMatchObject({
      status: 'error',
      error: {
        code: 'PARTNER_UNKNOWN',
        details: { role: 'sender', standard: 'tradacoms', elements: ['STX02'] },
      },
    });
    expect(documents).toEqual([]);
  });

  it('REQ-PRT-001 WP-703 AC6 an unknown STX sender under policy accept leaves the sender unset', async () => {
    const w = await world({ leg: { unknownPartnerPolicy: 'accept' } });
    const { file, documents } = await parseFile(
      w,
      transmission([widget(1)], 'TX9', '5000000000000'),
    );
    expect(file.status).toBe('ok');
    expect(documents).toHaveLength(1);
    expect(documents[0]?.fromPartnerId).toBeUndefined();
    expect(documents[0]?.toPartnerId).toBe(SUPPLIER);
  });

  it('REQ-GRM-004 Q-825 WP-703 a wrong END count or a gap in the MHD references fails the file', async () => {
    const w = await world();
    const count = await parseFile(w, THREE.replace('END=3', 'END=4'));
    expect(count.file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
    const gap = await parseFile(w, transmission([widget(1), widget(3)], 'TX0002'));
    expect(gap.file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
    expect(gap.documents).toEqual([]);
  });

  it('REQ-GRM-004 WP-703 a wrong MTR count fails only its own document', async () => {
    const w = await world();
    const broken = widget(2).replace('MTR=3', 'MTR=4');
    const { file, documents } = await parseFile(w, transmission([widget(1), broken, widget(3)]));
    expect(file.status).toBe('ok');
    expect(documents.map((d) => d.status)).toEqual(['queued', 'error', 'queued']);
    expect(documents[1]?.error?.code).toBe('ENVELOPE_INVALID');
  });

  it('Q-741 WP-703 messages without a transmission fail ENVELOPE_INVALID', async () => {
    const w = await world({ leg: { editype: 'tradacoms' } });
    const { file } = await parseFile(w, widget(1) + widget(2));
    expect(file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
  });

  it('Q-741 WP-703 a message type without a grammar is CONFIG_INVALID', async () => {
    const other = transmission(["MHD=1+OTHER:2'WID=A'MTR=3'"]);
    const { file } = await parseFile(await world(), other);
    expect(file).toMatchObject({
      status: 'error',
      error: { code: 'CONFIG_INVALID', details: { messageType: 'OTHER_2' } },
    });
  });

  it('REQ-ACK-001 Q-741 WP-703 a partner that asks for acknowledgements gets none, without error', async () => {
    const partners = TRADACOMS_PARTNERS.map((p) => ({
      ...p,
      attributes: { acknowledgement: { kind: 'edifact-contrl', level: 'message', when: 'always' } },
    })) as CompiledPartner[];
    const { failed, file, documents } = await parseFile(await world({ partners }), THREE);
    expect(failed).toEqual([]);
    expect(file.status).toBe('ok');
    expect(documents.map((d) => d.kind)).toEqual(['document', 'document', 'document']);
  });
});

describe('TRADACOMS chunks (WP-703)', () => {
  it('REQ-ENG-008 WP-703 a chunked transmission with a byte order mark gives every message exactly once', async () => {
    const count = MAX_CHUNK_DOCUMENTS + 1;
    const messages = Array.from({ length: count }, (_, i) => widget(i + 1));
    const input = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(transmission(messages)),
    ]);
    const w = await world({ leg: { editype: 'tradacoms' } });
    const file = await receive(w, input);
    const chunks = planChunks(input, 'tradacoms');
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
    expect(all.map((d) => d.controlRef)).toEqual(messages.map((_, i) => String(i + 1)));
    expect(all.every((d) => d.fromPartnerId === BUYER && d.status === 'queued')).toBe(true);
    // Each chunk job finds the transmission reference its file recorded: no repeat is reported.
    expect(await ownerOf(w, 'TX0001')).toBe(file.id);
    for (const id of ids) {
      expect((await events(w, id)).filter((e) => e.code === 'DUPLICATE_CONTROL_NUMBER')).toEqual(
        [],
      );
    }
  }, 60_000);
});
