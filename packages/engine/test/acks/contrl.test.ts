import type { AcknowledgementSettings } from '@spur/domain';
import { parseEdifactInterchange, serializeDocument } from '@spur/edi-core';
import { describe, expect, it } from 'vitest';
import { createRunFunctions } from '../../src/index.ts';
import { EDIFACT_SETTINGS, processJob, profile } from '../envelope/support.ts';
import { TENANT } from '../framework/support.ts';
import {
  BUYER,
  compiled,
  documentsOf,
  grammarRow,
  interchange,
  ORDERS,
  ordersMessage,
  registry,
  SUPPLIER,
} from '../parse/support.ts';
import { ACTOR, work } from '../runs/support.ts';
import { publish } from '../translate/support.ts';
import {
  ACK_LEG,
  acknowledge,
  ackWorld,
  CONTRL,
  notSent,
  readAcks,
  runChunks,
  warnings,
} from './support.ts';

// CONTRL as TRADE/WP.4/R.1186 defines it (WP-308a). Expected segments follow its section 5.2.3
// layouts: UCI 0020, S002, S003, 0083, 0085, 0013, S011; UCM 0062, S009, 0083, 0085, 0013, S011;
// UCS 0096, 0085; UCD 0085, S011 (0098 counts the segment tag as 1); UCF 0048, S006, S007, 0083.

type Level = 'interchange' | 'message';
const contrl = (level: Level, when: AcknowledgementSettings['when'] = 'always') =>
  ({ kind: 'edifact-contrl', level, when }) as const;

/** QTY (segment 7) C186 6060 is numeric: element 2 counting the tag, component 2. */
const badOrders = (ref: string) => ordersMessage(ref).replace("QTY+21:1'", "QTY+21:ABC'");
const UCI = 'UCI+IC1+SPURBUYER:ZZ+SPURSUPPLIER:ZZ';
const ORDERS_ID = 'ORDERS:D:96A:UN';

/** The segments of a CONTRL file between UNH and UNT. */
const body = (content: string | undefined): string[] =>
  (content ?? '').split("'").filter((s) => s !== '' && !/^(UNA|UNB|UNZ|UNH|UNT)\+/.test(s));

/** An interchange whose messages sit in one UNG..UNE. */
const grouped = (messages: string[]): string =>
  interchange([
    `UNG+ORDERS+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+261221:0930+G1+UN+D:96A'${messages.join('')}UNE+${messages.length}+G1'`,
  ]);

describe('WP-308a CONTRL generation', () => {
  it('AC1 REQ-ACK-001 message level names each message with its status and error locations', async () => {
    const world = await ackWorld(contrl('message'));
    const { id, documents, files, contents } = await acknowledge(
      world,
      interchange([ordersMessage('1'), badOrders('2')]),
    );
    expect(body(contents[0])).toEqual([
      `${UCI}+7`,
      `UCM+1+${ORDERS_ID}+7`,
      `UCM+2+${ORDERS_ID}+4`,
      'UCS+7',
      'UCD+37+2:2',
    ]);
    expect(contents[0]).toMatch(
      /^UNB\+UNOC:3\+SPUR:ZZ\+DEMOBUYER:ZZ\+[^']+'UNH\+1\+CONTRL:2:2:UN'/,
    );
    expect(documents).toMatchObject([{ status: 'ok', messageType: 'CONTRL' }]);
    expect(files).toMatchObject([
      {
        stage: 'enveloped',
        messageType: 'CONTRL',
        fromPartnerId: SUPPLIER,
        toPartnerId: BUYER,
        parentIds: [id],
      },
    ]);
  });

  it('AC1 REQ-ACK-001 interchange level gives one status and names only the rejected messages', async () => {
    const world = await ackWorld(contrl('interchange'));
    const mixed = await acknowledge(world, interchange([ordersMessage('1'), badOrders('2')]));
    expect(body(mixed.contents[0])).toEqual([
      `${UCI}+7`,
      `UCM+2+${ORDERS_ID}+4`,
      'UCS+7',
      'UCD+37+2:2',
    ]);
    const clean = await acknowledge(world, interchange([ordersMessage('1'), ordersMessage('2')]));
    expect(body(clean.contents[0])).toEqual([`${UCI}+7`]);
  });

  it('AC1 REQ-ACK-001 Q-276 interchange level with every message rejected sends UCI 7 and a UCM 4 for each (R.1186 Annex A example 11)', async () => {
    const world = await ackWorld(contrl('interchange'));
    const bad = await acknowledge(world, interchange([badOrders('1'), badOrders('2')]));
    expect(body(bad.contents[0])).toEqual([
      `${UCI}+7`,
      `UCM+1+${ORDERS_ID}+4`,
      'UCS+7',
      'UCD+37+2:2',
      `UCM+2+${ORDERS_ID}+4`,
      'UCS+7',
      'UCD+37+2:2',
    ]);
  });

  it.each(['interchange', 'message'] as const)(
    'AC1 REQ-ACK-001 R.1186 code 30 functional groups mixed with loose messages reject the interchange, at %s level',
    async (level) => {
      const world = await ackWorld(contrl(level, 'on-error'));
      const group = `UNG+ORDERS+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+261221:0930+G1+UN+D:96A'${ordersMessage('1')}UNE+1+G1'`;
      const input = interchange([group, ordersMessage('2')]);
      // UNZ counting the one group, as the codec reads it, and counting both entries.
      for (const unz of ['UNZ+1+IC1', 'UNZ+2+IC1']) {
        const sent = await acknowledge(world, input.replace('UNZ+2+IC1', unz));
        const { id, file, documents, contents } = sent;
        expect(body(contents[0])).toEqual([`${UCI}+4+30`]);
        // The engine rejects the interchange too, so a resend is not processed twice.
        const error = { code: 'ENVELOPE_INVALID', message: expect.stringContaining('mixes') };
        expect(file, unz).toMatchObject({ status: 'error', error });
        const children = await documentsOf(world, id);
        expect(children.filter((c) => c.direction === 'in' && c.kind === 'document')).toEqual([]);
        // Nothing goes on to translation: the CONTRL is the only document sent.
        expect(documents.map((d) => d.messageType)).toEqual(['CONTRL']);
      }
    },
  );

  it('AC1 REQ-ACK-001 Q-276 point 7 an envelope error in UNE fails the file and rejects the interchange without 0013', async () => {
    const world = await ackWorld(contrl('message'));
    const input = grouped([ordersMessage('1'), ordersMessage('2')]).replace('UNE+2+G1', 'UNE+5+G1');
    const { id, file, documents, contents } = await acknowledge(world, input);
    expect(file).toMatchObject({ status: 'error', error: { code: 'ENVELOPE_INVALID' } });
    const children = await documentsOf(world, id);
    expect(children.filter((c) => c.direction === 'in' && c.kind === 'document')).toEqual([]);
    expect(documents.map((d) => d.messageType)).toEqual(['CONTRL']);
    // Annex C allows no UNE in UCI 0013, so the UCI names no segment; there is no UCF (Q-276 point 7 open).
    expect(body(contents[0])).toEqual([`${UCI}+4+29`]);
  });

  it('AC1 REQ-ACK-001 message level answers an interchange with functional groups in segment group 3', async () => {
    const world = await ackWorld(contrl('message'));
    const { contents } = await acknowledge(world, grouped([ordersMessage('1'), badOrders('2')]));
    expect(body(contents[0])).toEqual([
      `${UCI}+7`,
      'UCF+G1+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+7',
      `UCM+1+${ORDERS_ID}+7`,
      `UCM+2+${ORDERS_ID}+4`,
      'UCS+7',
      'UCD+37+2:2',
    ]);
  });

  it('AC1 REQ-ACK-001 a missing segment is the one before its place, and a wrong UNT count is the message', async () => {
    const world = await ackWorld(contrl('message'));
    const noBgm = ordersMessage('1').replace("BGM+220+PO-1+9'", '').replace('UNT+9', 'UNT+8');
    const count = ordersMessage('2').replace('UNT+9', 'UNT+5');
    const { contents } = await acknowledge(world, interchange([noBgm, count]));
    expect(body(contents[0])).toEqual([
      `${UCI}+7`,
      `UCM+1+${ORDERS_ID}+4`,
      'UCS+1+13',
      `UCM+2+${ORDERS_ID}+4+29+UNT`,
    ]);
  });

  it('REQ-ACK-001 rejects the interchange of a file whose envelope is broken', async () => {
    const world = await ackWorld(contrl('message'));
    const input = interchange([ordersMessage('1')]).replace("UNZ+1+IC1'", "UNZ+1+IC2'");
    const { file, contents } = await acknowledge(world, input);
    expect(file.status).toBe('error');
    expect(body(contents[0])).toEqual([`${UCI}+4+28+UNZ`]);
  });

  it.each(['always', 'on-error'] as const)(
    'AC2 REQ-ACK-001 a message with warnings only is accepted with its errors named, when %s',
    async (when) => {
      const strictness = { ...ORDERS.syntax?.strictness, length: 'warn' as const };
      const lenient = { ...ORDERS, syntax: { ...ORDERS.syntax, strictness } };
      const grammars = [grammarRow(lenient, TENANT), grammarRow(CONTRL)];
      const long = ordersMessage('2').replace('LIN+1++ITEM:EN', `LIN+1++${'X'.repeat(36)}:EN`);
      const input = interchange([ordersMessage('1'), long]);
      const message = await acknowledge(
        await ackWorld(contrl('message', when), { grammars }),
        input,
      );
      expect(message.file.status).toBe('ok');
      expect(body(message.contents[0])).toEqual([
        `${UCI}+7`,
        `UCM+1+${ORDERS_ID}+7`,
        `UCM+2+${ORDERS_ID}+7`,
        'UCS+6',
        'UCD+39+4:1',
      ]);
      const level = await acknowledge(
        await ackWorld(contrl('interchange', when), { grammars }),
        input,
      );
      expect(body(level.contents[0])).toEqual([`${UCI}+7`]);
    },
  );

  it('AC3 Q-258 the CONTRL it sends round-trips through the EDIFACT codec with the pack grammar', async () => {
    const world = await ackWorld(contrl('message'));
    const { contents } = await acknowledge(world, grouped([ordersMessage('1'), badOrders('2')]));
    const sent = contents[0] ?? '';
    const grammar = compiled(CONTRL);
    const parsed = parseEdifactInterchange(new TextEncoder().encode(sent), grammar);
    expect(parsed.issues).toEqual([]);
    const tree = parsed.documents[0]?.tree;
    if (tree === undefined) throw new Error('no message');
    const written = serializeDocument(tree, grammar, { registry });
    expect(written.issues).toEqual([]);
    const message = new TextDecoder().decode(written.bytes);
    expect(sent).toContain(message);
    expect(message).toMatch(/^UNH\+.*UNT\+8\+[^']+'$/);
  });

  it('REQ-ACK-001 R.1186 1.3.7 CONTRL messages are not answered, nor named among others', async () => {
    const world = await ackWorld(contrl('message'));
    const received = `UNH+9+CONTRL:2:2:UN'UCI+IC7+SPURSUPPLIER:ZZ+SPURBUYER:ZZ+7'UNT+3+9'`;
    const alone = await acknowledge(world, interchange([received]));
    expect(alone.documents).toEqual([]);
    const mixed = await acknowledge(world, interchange([ordersMessage('1'), received]));
    expect(body(mixed.contents[0])).toEqual([`${UCI}+7`, `UCM+1+${ORDERS_ID}+7`]);
  });

  it('REQ-ACK-001 Q-276 an interchange in syntax version 4 is answered with the syntax version 3 CONTRL', async () => {
    const world = await ackWorld(contrl('message'));
    const input = interchange(
      [ordersMessage('1'), badOrders('2')],
      'UNB+UNOC:4+SPURBUYER:ZZ+SPURSUPPLIER:ZZ',
    ).replace('261221:0930', '20261221:0930');
    const { id, file, documents, contents } = await acknowledge(world, input);
    expect(file.status).toBe('ok');
    expect(documents).toMatchObject([{ status: 'ok', messageType: 'CONTRL' }]);
    expect(contents[0]).toMatch(
      /^UNB\+UNOC:3\+SPUR:ZZ\+DEMOBUYER:ZZ\+[^']+'UNH\+1\+CONTRL:2:2:UN'/,
    );
    expect(body(contents[0])).toEqual([
      `${UCI}+7`,
      `UCM+1+${ORDERS_ID}+7`,
      `UCM+2+${ORDERS_ID}+4`,
      'UCS+7',
      'UCD+37+2:2',
    ]);
    expect(await warnings(world, id)).toEqual([]);
  });

  it('Q-258 without a CONTRL grammar in the snapshot sends nothing and warns on the inbound file', async () => {
    const world = await ackWorld(contrl('message'), { grammars: [grammarRow(ORDERS)] });
    const { id, documents } = await acknowledge(world, interchange([ordersMessage('1')]));
    expect(documents).toEqual([]);
    expect(await warnings(world, id)).toEqual([notSent('CONTRL')]);
  });

  it('REQ-ACK-002 R.1186 1.3 the CONTRL interchange has no functional group and asks for no acknowledgement', async () => {
    const settings = {
      ...EDIFACT_SETTINGS,
      acknowledgementRequest: true,
      groups: { sender: { id: 'SPUR' }, recipient: { id: 'DEMOBUYER' } },
    };
    const world = await ackWorld(contrl('message'), {
      envelopeProfiles: [profile('p-edifact', settings)],
    });
    const { contents } = await acknowledge(world, interchange([ordersMessage('1')]));
    expect(contents[0]).not.toMatch(/'UNG\+/);
    expect(contents[0]).toMatch(/^UNB\+UNOC:3\+SPUR:ZZ\+DEMOBUYER:ZZ\+[\d:]+\+\d+'UNH/);
  });
});

describe('WP-308a CONTRL: settings, re-runs and chunks', () => {
  it('AC5 REQ-ACK-002 on-error sends none for a clean file and one for a file with errors; never sends none', async () => {
    const clean = interchange([ordersMessage('1')]);
    const wrong = interchange([ordersMessage('1'), badOrders('2')]);
    const onError = await ackWorld(contrl('message', 'on-error'));
    expect((await acknowledge(onError, clean)).documents).toEqual([]);
    expect((await acknowledge(onError, wrong)).documents).toHaveLength(1);
    const never = await ackWorld(contrl('message', 'never'));
    expect((await acknowledge(never, wrong)).documents).toEqual([]);
  });

  it('AC5 REQ-ENG-004 running the process job again makes no second CONTRL', async () => {
    const world = await ackWorld(contrl('message'));
    const first = await acknowledge(world, interchange([ordersMessage('1'), badOrders('2')]));
    world.adapters.clock.advanceSeconds(301);
    await processJob(world, first.id);
    const again = await readAcks(world, first.id);
    expect(again.files.map((f) => f.id)).toEqual(first.files.map((f) => f.id));
    expect(again.contents).toEqual(first.contents);
  });

  it('AC5 REQ-ENG-008 one chunk job answers an interchange that spans chunks, with every message', async () => {
    const world = await ackWorld(contrl('interchange'));
    const messages = Array.from({ length: 501 }, (_, i) =>
      i === 1 ? badOrders(String(i + 1)) : ordersMessage(String(i + 1)),
    );
    const { id, chunks } = await runChunks(world, interchange(messages));
    const { documents, contents } = await readAcks(world, id);
    expect(documents).toHaveLength(1);
    expect(body(contents[0])).toEqual([`${UCI}+7`, `UCM+2+${ORDERS_ID}+4`, 'UCS+7', 'UCD+37+2:2']);
    expect(chunks.map((c) => c.status)).toEqual(['ok', 'ok']);
  }, 60_000);

  it('AC5 section 8 a CONTRL whose leg is gone is retried through the corrected leg', async () => {
    const world = await ackWorld(
      { ...contrl('message'), outboundLegId: BUYER },
      { legs: [ACK_LEG] },
    );
    const { id, documents } = await acknowledge(world, interchange([ordersMessage('1')]));
    expect(documents).toMatchObject([{ status: 'error', error: { code: 'CONFIG_INVALID' } }]);
    const { partners } = await world.adapters.configSnapshots.current(TENANT);
    const acknowledgement = { ...contrl('message'), outboundLegId: ACK_LEG.id };
    await publish(world, {
      partners: partners.map((p) =>
        p.id === BUYER ? { ...p, attributes: { acknowledgement } } : p,
      ),
    });
    const runs = createRunFunctions(world.deps);
    const ids = documents.map((d) => d.id);
    expect((await runs.retryArtifacts(TENANT, ids, ACTOR)).problems).toEqual([]);
    await work(world);
    const again = await readAcks(world, id);
    expect(again.documents.map((d) => d.status)).toEqual(['ok']);
    expect(body(again.contents[0])).toEqual([`${UCI}+7`, `UCM+1+${ORDERS_ID}+7`]);
  });
});
