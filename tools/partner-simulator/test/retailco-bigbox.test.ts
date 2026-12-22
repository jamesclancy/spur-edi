import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { invoicD96a, x12Document } from '../src/documents.ts';
import { buildContrl, CONTRL_ACCEPTED, CONTRL_REJECTED, sniffEdifact } from '../src/edifact.ts';
import {
  bigboxDocument,
  checkBigboxReturns,
  runBigbox,
  type SentX12,
} from '../src/personas/bigbox.ts';
import { checkRetailcoReturns, retailcoDocument, runRetailco } from '../src/personas/retailco.ts';
import { SeededRandom } from '../src/random.ts';
import { localFolder } from '../src/remote.ts';
import { bigbox, every, retailco, steppedClock, tempDir, testContext } from './helpers.ts';

const SPUR = { id: 'SPUR', qualifier: 'ZZ' };
const RETAILCO = { id: 'RETAILCO', qualifier: 'ZZ' };
const BIGBOX = { id: 'BIGBOX', qualifier: 'ZZ' };

const contrl = (
  ref: string,
  action: typeof CONTRL_ACCEPTED | typeof CONTRL_REJECTED = CONTRL_ACCEPTED,
  to = RETAILCO,
) =>
  buildContrl({
    from: [SPUR.id, SPUR.qualifier],
    to: [to.id, to.qualifier],
    prepared: ['261221', '1000'],
    ref: '900001',
    acknowledged: { ref, sender: [RETAILCO.id], recipient: [SPUR.id] },
    action,
  });
const invoic = (to = RETAILCO) => invoicD96a(new SeededRandom('inv'), SPUR, to).text;

describe('RetailCo checker (AC2)', () => {
  const p = retailco();

  it('AC2 accepts an INVOIC and a CONTRL for the interchange sent', () => {
    expect(checkRetailcoReturns(p, ['123'], [invoic(), contrl('123')])).toEqual({
      received: 2,
      mismatches: [],
    });
  });

  it('AC2 reports a missing INVOIC or a missing CONTRL as a mismatch', () => {
    expect(checkRetailcoReturns(p, ['123'], [contrl('123')]).mismatches).toEqual([
      'missing INVOIC',
    ]);
    expect(checkRetailcoReturns(p, ['123'], [invoic()]).mismatches).toEqual(['missing CONTRL']);
    expect(checkRetailcoReturns(p, ['123'], [invoic(), contrl('999')]).mismatches).toEqual([
      'unexpected document',
      'missing CONTRL',
    ]);
  });

  it('AC2 reports rejections, wrong recipients, malformed files and unexpected types', () => {
    expect(
      checkRetailcoReturns(p, ['1'], [invoic(), contrl('1', CONTRL_REJECTED)]).mismatches,
    ).toEqual(['CONTRL rejects the interchange', 'missing CONTRL']);
    expect(checkRetailcoReturns(p, ['1'], [invoic(BIGBOX), contrl('1')]).mismatches).toEqual([
      'wrong recipient',
    ]);
    expect(checkRetailcoReturns(p, ['1'], ['garbage', invoic(), contrl('1')]).mismatches).toEqual([
      'malformed interchange',
    ]);
    const orders = retailcoDocument(p, 's', 0).text;
    expect(
      checkRetailcoReturns(p, ['1'], [orders.replaceAll('SPUR', 'RETAILCO'), invoic(), contrl('1')])
        .mismatches,
    ).toEqual(['unexpected document']);
    const onlyContrl = retailco({ expects: ['CONTRL'] });
    expect(checkRetailcoReturns(onlyContrl, ['1'], [invoic(), contrl('1')]).mismatches).toEqual([
      'unexpected document',
    ]);
  });

  it('AC2 uploads an ORDERS D96A interchange and checks what comes back in its return folder', async () => {
    const root = await tempDir();
    const sftp = localFolder(join(root, 'sftp'));
    await sftp.put(p.channel.returnDir, 'old-file.edi', Buffer.from('from an earlier run'));
    // A stand-in for Spur: answers each uploaded interchange with a CONTRL and an INVOIC.
    const stop = every(20, async () => {
      for (const name of await sftp.list(p.channel.uploadDir)) {
        const env = sniffEdifact((await sftp.get(p.channel.uploadDir, name)).toString());
        if (!env || (await sftp.list(p.channel.returnDir)).includes(`contrl-${env.ref}.edi`))
          continue;
        await sftp.put(p.channel.returnDir, `contrl-${env.ref}.edi`, Buffer.from(contrl(env.ref)));
        await sftp.put(p.channel.returnDir, `invoic-${env.ref}.edi`, Buffer.from(invoic()));
      }
    });
    try {
      const [result] = await runRetailco(
        retailco({ timing: { responseTimeoutSeconds: 5, pollIntervalMs: 20, settleMs: 0 } }),
        testContext(root),
      );
      expect(result).toMatchObject({
        scenario: 'orders-invoic-contrl',
        sent: 1,
        expected: 2,
        received: 2,
        mismatches: [],
      });
      const [uploaded] = await sftp.list(p.channel.uploadDir);
      const env = sniffEdifact((await sftp.get(p.channel.uploadDir, uploaded ?? '')).toString());
      expect(env).toMatchObject({
        messageTypes: ['ORDERS'],
        sender: 'RETAILCO',
        recipient: 'SPUR',
      });
    } finally {
      stop();
    }
  });

  it('AC2 an unexpected document that arrives after INVOIC and CONTRL is still reported', async () => {
    const root = await tempDir();
    const sftp = localFolder(join(root, 'sftp'));
    const persona = retailco({
      timing: { responseTimeoutSeconds: 5, pollIntervalMs: 20, settleMs: 100 },
    });
    const ref = retailcoDocument(persona, 'test-seed', 0).ref;
    const clock = steppedClock(async (step) => {
      if (step === 0) {
        await sftp.put(persona.channel.returnDir, 'contrl.edi', Buffer.from(contrl(ref)));
        await sftp.put(persona.channel.returnDir, 'invoic.edi', Buffer.from(invoic()));
      }
      // Late: a CONTRL for an interchange never sent, once the expected set is complete.
      if (step === 2) await sftp.put(persona.channel.returnDir, 'x.edi', Buffer.from(contrl('9')));
    });
    const [result] = await runRetailco(persona, testContext(root, { clock }));
    expect(result).toMatchObject({ received: 2, mismatches: ['unexpected document'] });
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(20 + 100);
  });

  it('AC2 a run with no answer reports both responses missing; SFTP failures are reported', async () => {
    const root = await tempDir();
    const [missing] = await runRetailco(retailco({ documents: 2 }), testContext(root));
    expect(missing?.mismatches).toEqual([
      'missing CONTRL',
      'missing CONTRL',
      'missing INVOIC',
      'missing INVOIC',
    ]);
    const down = testContext(root, { openSftp: () => Promise.reject(new Error('refused')) });
    expect((await runRetailco(p, down))[0]?.mismatches).toEqual(['sftp upload failed']);
    const readOnly = testContext(root, {
      openSftp: async () => ({
        ...localFolder(root),
        put: () => Promise.reject(new Error('denied')),
      }),
    });
    expect((await runRetailco(p, readOnly))[0]?.mismatches).toEqual(['sftp upload failed']);
  });
});

describe('BigBox checker (AC3)', () => {
  const p = bigbox();
  const sent: SentX12 = { control: '000000005', groupControl: '321', setControl: '0001' };
  const ack = (groupControl = '321', status = 'A') => {
    const text = x12Document(new SeededRandom('997'), '997', SPUR, BIGBOX, {
      ack: { functionalId: 'PO', groupControl, setType: '850', setControl: '0001' },
    }).text;
    return status === 'A' ? text : text.replace('AK9*A', `AK9*${status}`);
  };
  const doc = (type: string, to = BIGBOX) =>
    x12Document(new SeededRandom(type), type, SPUR, to).text;

  it('AC3 accepts 855, 856, 810 and 997 placed in the stub outbox', () => {
    expect(checkBigboxReturns(p, [sent], [doc('855'), doc('856'), doc('810'), ack()])).toEqual({
      received: 4,
      mismatches: [],
    });
  });

  it('AC3 reports a wrong control number as a mismatch', () => {
    const bad = doc('856').replace(/IEA\*1\*\d+/, 'IEA*1*123456789');
    expect(checkBigboxReturns(p, [sent], [doc('855'), bad, doc('810'), ack()]).mismatches).toEqual([
      'control number mismatch in envelope',
      'missing 856',
    ]);
    expect(
      checkBigboxReturns(p, [sent], [doc('855'), doc('856'), doc('810'), ack('999')]).mismatches,
    ).toEqual(['997 references a wrong group control number', 'missing 997']);
  });

  it('AC3 reports missing types, rejections, wrong recipients and unexpected documents', () => {
    expect(checkBigboxReturns(p, [sent], []).mismatches).toEqual([
      'missing 855',
      'missing 856',
      'missing 810',
      'missing 997',
    ]);
    expect(
      checkBigboxReturns(p, [sent], [doc('855'), doc('856'), doc('810'), ack('321', 'R')])
        .mismatches,
    ).toEqual(['997 rejects the group', 'missing 997']);
    const all = [doc('856'), doc('810'), ack()];
    expect(checkBigboxReturns(p, [sent], [doc('855', RETAILCO), ...all]).mismatches).toEqual([
      'wrong recipient',
    ]);
    expect(checkBigboxReturns(p, [sent], [doc('850'), doc('855'), ...all]).mismatches).toEqual([
      'unexpected document',
    ]);
    expect(checkBigboxReturns(p, [sent], ['junk', doc('855'), ...all]).mismatches).toEqual([
      'malformed interchange',
    ]);
    const no997 = bigbox({ expects: ['855'] });
    expect(checkBigboxReturns(no997, [sent], [doc('855'), ack()]).mismatches).toEqual([
      'unexpected document',
    ]);
  });

  it('AC3 drops an X12 850 into the stub inbox and reads answers from new outbox transfers', async () => {
    const root = await tempDir();
    const ctx = testContext(root);
    const outbox = join(ctx.as2StubRoot, 'outbox', p.channel.outboxConnectorId);
    // An earlier transfer is ignored.
    await mkdir(join(outbox, 'old-transfer'), { recursive: true });
    await writeFile(join(outbox, 'old-transfer', 'x.x12'), 'junk');
    const inbox = join(ctx.as2StubRoot, 'inbox', p.channel.inboxChannelId);
    const stop = every(20, async () => {
      const names = await readdir(inbox).catch(() => []);
      for (const name of names) {
        const order = await readFile(join(inbox, name), 'latin1');
        const groupControl = /GS\*PO\*[^*]*\*[^*]*\*[^*]*\*[^*]*\*(\d+)/.exec(order)?.[1] ?? '';
        for (const [i, text] of [doc('855'), doc('856'), doc('810'), ack(groupControl)].entries()) {
          const transfer = join(outbox, `transfer-${name}-${i}`);
          await mkdir(transfer, { recursive: true });
          await writeFile(join(transfer, 'manifest.json'), '{}');
          await writeFile(join(transfer, `doc-${i}.x12`), text);
        }
        await rm(join(inbox, name));
      }
    });
    try {
      const [result] = await runBigbox(
        bigbox({ timing: { responseTimeoutSeconds: 5, pollIntervalMs: 20, settleMs: 0 } }),
        ctx,
      );
      expect(result).toMatchObject({ sent: 1, expected: 4, received: 4, mismatches: [] });
    } finally {
      stop();
    }
    expect(bigboxDocument(p, 'test-seed', 0).name).toMatch(/^x12-850-\d+\.x12$/);
  });

  it('AC3 an unexpected document that arrives after 855, 856, 810 and 997 is still reported', async () => {
    const root = await tempDir();
    const persona = bigbox({
      timing: { responseTimeoutSeconds: 5, pollIntervalMs: 20, settleMs: 100 },
    });
    const { groupControl } = bigboxDocument(persona, 'test-seed', 0);
    const outbox = join(root, 'as2', 'outbox', persona.channel.outboxConnectorId);
    const transfer = async (name: string, text: string) => {
      await mkdir(join(outbox, name), { recursive: true });
      await writeFile(join(outbox, name, 'manifest.json'), '{}');
      await writeFile(join(outbox, name, 'doc.x12'), text);
    };
    const clock = steppedClock(async (step) => {
      if (step === 0) {
        for (const [i, text] of [doc('855'), doc('856'), doc('810'), ack(groupControl)].entries())
          await transfer(`t-${i}`, text);
      }
      // Late: a document BigBox never expects, once the expected set is complete.
      if (step === 2) await transfer('t-late', doc('850'));
    });
    const [result] = await runBigbox(persona, testContext(root, { clock }));
    expect(result).toMatchObject({ received: 4, mismatches: ['unexpected document'] });
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(20 + 100);
  });

  it('AC3 a run with no answers reports every type missing; a failed drop is reported', async () => {
    const root = await tempDir();
    const [result] = await runBigbox(p, testContext(root));
    expect(result?.mismatches).toEqual([
      'missing 855',
      'missing 856',
      'missing 810',
      'missing 997',
    ]);
    const ctx = testContext(await tempDir());
    await mkdir(ctx.as2StubRoot, { recursive: true });
    await writeFile(join(ctx.as2StubRoot, 'inbox'), 'not a folder');
    const [failed] = await runBigbox(p, ctx);
    expect(failed?.mismatches).toEqual(['as2 stub drop failed']);
  });
});
