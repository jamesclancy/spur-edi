// WP-703: TRADACOMS end to end on the memory stack, and the STX an outbound transmission gets from
// its envelope profile and counter (REQ-ENV-003, REQ-ENV-005, Q-741 point 3, Q-825).
import type { CompleteEnvelopeSettings } from '@spur/domain';
import { type Node, tokenizeTradacoms } from '@spur/edi-core';
import type { CompiledEnvelopeProfile, ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { expectsAck } from '../../src/deliver/ack.ts';
import { TENANT } from '../framework/support.ts';
import { BUYER, grammarRow, receive } from '../parse/support.ts';
import {
  BUYER_CODE,
  SUPPLIER_CODE,
  THREE,
  TRADACOMS_PARTNERS,
  TRADACOMS_SETTINGS,
  WIDGET,
  widgetOut,
} from '../parse/tradacoms-support.ts';
import {
  bundle,
  mappingSource,
  publish,
  stubRuntime,
  translateWorld,
  withScripts,
} from '../translate/support.ts';
import { outLeg, processJob, profile, readOutbound } from './support.ts';

/** The inbound WIDGET file goes to a mapping that writes `outputs()` for each message. */
async function world(
  outputs: () => ScriptOutputDocument[],
  envelopeProfiles: CompiledEnvelopeProfile[] = [profile('p-tradacoms', TRADACOMS_SETTINGS)],
) {
  const widget = { editype: 'tradacoms', messageType: 'WIDGET_1' } as const;
  const mapping = await bundle(mappingSource(''), { from: widget, to: widget });
  const w = await translateWorld(mapping, {
    grammars: [grammarRow(WIDGET)],
    partners: TRADACOMS_PARTNERS,
  });
  const { routes } = await w.adapters.configSnapshots.current(TENANT);
  await publish(w, {
    routes: routes.map((r) => ({ ...r, outbound: [outLeg()] })),
    envelopeProfiles,
  });
  const { runtime } = stubRuntime(() => ({ outputs: outputs() }));
  return { ...w, deps: withScripts(w, runtime), adapters: { ...w.adapters, scripts: runtime } };
}

const numbered = () => {
  let n = 0;
  return () => [widgetOut(`OUT-${++n}`)];
};

async function run(w: Awaited<ReturnType<typeof world>>, input = THREE) {
  const { id } = await receive(w, input);
  return readOutbound(w, id, await processJob(w, id));
}

/** STX elements of a written transmission, split at the separators. */
const stx = (text: string): string[] => (text.split("'")[0] ?? '').slice(4).split('+');

describe('TRADACOMS end to end (WP-703 AC1)', () => {
  it('REQ-ENG-040 WP-703 AC1 a file of three messages is translated into TRADACOMS files with a valid STX..END', async () => {
    const w = await world(numbered());
    const { failed, documents, files, contents } = await run(w);
    expect(failed).toEqual([]);
    expect(documents).toHaveLength(3);
    for (const doc of documents) expect(doc).toMatchObject({ toPartnerId: BUYER, status: 'ok' });
    expect(files).toHaveLength(3);
    expect(files.map((f) => f.controlRef)).toEqual(['1', '2', '3']);
    expect(files[0]).toMatchObject({ editype: 'tradacoms', messageType: 'WIDGET_1' });
    const [first = ''] = contents;
    // Received 2026-12-23 10:00 UTC (the test clock): the envelope time is when the file arrived.
    expect(first).toBe(
      `STX=ANA:1+${SUPPLIER_CODE}:SPUR+${BUYER_CODE}:BUYER CO+261223:100000+1'` +
        "MHD=1+WIDGET:1'WID=OUT-1'MTR=3'END=1'",
    );
    for (const text of contents) {
      expect(tokenizeTradacoms(Buffer.from(text), WIDGET).issues).toEqual([]);
    }
  });

  it('REQ-ACK-004 Q-741 WP-703 no acknowledgement is expected for an outbound TRADACOMS file', () => {
    const [buyer] = TRADACOMS_PARTNERS;
    const partner = buyer && { ...buyer, attributes: { acknowledgesOurFiles: true } };
    expect(expectsAck({ editype: 'tradacoms', messageType: 'WIDGET_1' }, partner)).toBe(false);
  });

  it('REQ-ENV-005 WP-703 every profile field goes to its STX element', async () => {
    const w = await world(numbered(), [
      profile('p', {
        ...TRADACOMS_SETTINGS,
        syntaxIdentifier: 'ANAA',
        sender: { name: "O'NEIL+CO" },
        receiverReference: 'THEIRS',
        applicationReference: 'WIDGET',
        priority: 'B',
      }),
    ]);
    const { contents } = await run(w);
    // The writer releases the special characters in a name (section 9 "Release character").
    expect(contents[0]?.split("'MHD=")[0]).toBe(
      `STX=ANAA:1+:O?'NEIL?+CO+${BUYER_CODE}:BUYER CO+261223:100000+1+THEIRS+WIDGET+B`,
    );
  });

  it('REQ-ENV-002 WP-703 a document that does not start with MHD is SERIALIZE_INVALID', async () => {
    const bare = widgetOut('X');
    const full = bare.tree as Node;
    const tree = { ...full, c: full.c?.slice(1) ?? [] };
    const w = await world(() => [{ ...bare, tree }]);
    const { documents, files } = await run(w);
    expect(files).toEqual([]);
    expect(documents[0]).toMatchObject({ status: 'error', error: { code: 'SERIALIZE_INVALID' } });
  });
});

describe('TRADACOMS control numbers and profiles (WP-703 AC3, AC5)', () => {
  it('REQ-ENV-003 WP-703 AC3 the transmission reference comes from the counter and wraps at the profile limit', async () => {
    const limited = { ...TRADACOMS_SETTINGS, controlNumberLimits: { transmission: 42 } };
    const w = await world(numbered(), [profile('p', limited)]);
    const key = `ctl:tradacoms:transmission:${BUYER}`;
    await w.adapters.tracking.resetCounter(TENANT, key, 41n);
    const { files, contents } = await run(w);
    expect(files.map((f) => f.controlRef)).toEqual(['42', '1', '2']);
    expect(contents.map((text) => stx(text)[4])).toEqual(['42', '1', '2']);
    // Q-825: each transmission numbers its own messages from 1, with no counter.
    for (const text of contents) expect(text).toContain("MHD=1+WIDGET:1'");
    expect(await w.adapters.tracking.getCounter(TENANT, key)).toBe(44n);
    expect(
      await w.adapters.tracking.getCounter(TENANT, `ctl:tradacoms:message:${BUYER}`),
    ).toBeNull();
  });

  it('REQ-ENV-005 WP-703 AC5 a partner override replaces only the fields it sets', async () => {
    const tenant = { ...TRADACOMS_SETTINGS, applicationReference: 'TENANT' };
    const partner = { editype: 'tradacoms', receiver: { code: '5099999000001' } };
    const w = await world(numbered(), [
      profile('p-tenant', tenant),
      profile('p-buyer', partner as unknown as CompleteEnvelopeSettings, BUYER),
    ]);
    const { contents } = await run(w);
    expect(stx(contents[0] ?? '')).toEqual([
      'ANA:1',
      `${SUPPLIER_CODE}:SPUR`,
      '5099999000001',
      '261223:100000',
      '1',
      '',
      'TENANT',
    ]);
  });

  it('REQ-ENV-005 WP-703 an incomplete TRADACOMS profile is CONFIG_INVALID', async () => {
    const { receiver: _receiver, ...partial } = TRADACOMS_SETTINGS;
    const w = await world(numbered(), [
      { id: 'p', editype: 'tradacoms', settings: partial as unknown as CompleteEnvelopeSettings },
    ]);
    const { documents } = await run(w);
    expect(documents[0]).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
  });
});
