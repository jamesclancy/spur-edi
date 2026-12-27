// WP-703b: an outbound TRADACOMS file leaves as one transmission (Q-895 option A) under merge
// policy `none`, on the memory stack. Message types are invented (Q-740).
import { childId } from '@spur/domain';
import { grammarSource, loadGrammar } from '@spur/grammar';
import type {
  CompiledEnvelopeProfile,
  CompiledOutboundLeg,
  JobQueue,
  ScriptResult,
} from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { writeTradacoms } from '../../src/envelope/write.ts';
import { TENANT } from '../framework/support.ts';
import { BUYER, grammarRow, parseFile, parseWorld, receive, treeOf } from '../parse/support.ts';
import {
  BUYER_CODE,
  detail,
  FILE_GRAMMARS,
  header,
  SUPPLIER_CODE,
  TRADACOMS_PARTNERS,
  TRADACOMS_SETTINGS,
  type TradacomsSettings,
  trailer,
  transmission,
  vat,
  WIDGET,
  widget,
} from '../parse/tradacoms-support.ts';
import {
  bundle,
  mappingSource,
  publish,
  stubRuntime,
  translateWorld,
  withScripts,
} from '../translate/support.ts';
import { deliverJobs, OUT_CHANNEL, outLeg, processJob, profile, readOutbound } from './support.ts';

const GRAMMARS = [WIDGET, FILE_GRAMMARS.WIDHDR_1, FILE_GRAMMARS.WIDTLR_1, FILE_GRAMMARS.WIDVAT_1];
const FILE = { header: 'WIDHDR_1', trailers: ['WIDTLR_1'] };
const WITH_FILE: TradacomsSettings = { ...TRADACOMS_SETTINGS, file: FILE };

/** One inbound WIDGET message goes to a mapping that returns what `result()` gives. */
async function world(
  result: () => Partial<ScriptResult>,
  settings: TradacomsSettings = WITH_FILE,
  legs: CompiledOutboundLeg[] = [outLeg()],
  profiles: CompiledEnvelopeProfile[] = [profile('p-tradacoms', settings)],
) {
  const widget = { editype: 'tradacoms', messageType: 'WIDGET_1' } as const;
  const mapping = await bundle(mappingSource(''), { from: widget, to: widget });
  const w = await translateWorld(mapping, {
    grammars: GRAMMARS.map((g) => grammarRow(g)),
    partners: TRADACOMS_PARTNERS,
  });
  const { routes } = await w.adapters.configSnapshots.current(TENANT);
  await publish(w, {
    routes: routes.map((r) => ({ ...r, outbound: legs })),
    envelopeProfiles: profiles,
  });
  const { runtime } = stubRuntime(result);
  return { ...w, deps: withScripts(w, runtime), adapters: { ...w.adapters, scripts: runtime } };
}

async function run(w: Awaited<ReturnType<typeof world>>) {
  const { id } = await receive(w, transmission([widget(1)]));
  const failed = await processJob(w, id);
  const out = await readOutbound(w, id, failed);
  // Every document of a file links to it, so each file is listed once per document.
  const first = out.files.map((f, i) => out.files.findIndex((g) => g.id === f.id) === i);
  return {
    ...out,
    files: out.files.filter((_, i) => first[i]),
    contents: out.contents.filter((_, i) => first[i]),
  };
}

const counter = (w: Awaited<ReturnType<typeof world>>) =>
  w.adapters.tracking.getCounter(TENANT, `ctl:tradacoms:transmission:${BUYER}`);

const segments = (text: string): string[] => text.split("'").filter((s) => s !== '');
const bodies = (text: string): string[] =>
  segments(text).filter((s) => !/^(STX|MHD|MTR|END|BAT|EOB)=/.test(s));

const fiveMessages = () => ({
  outputs: [header('F1'), detail('A'), detail('B'), detail('C'), trailer('T', '3')],
});

describe('TRADACOMS files under merge none (WP-703b)', () => {
  it('Q-895 REQ-GRM-006 WP-703b AC1 header, three details and a trailer leave as one transmission that reads back as five documents', async () => {
    const w = await world(fiveMessages);
    const { failed, documents, files, contents } = await run(w);
    expect(failed).toEqual([]);
    expect(documents).toHaveLength(5);
    for (const doc of documents) expect(doc.status).toBe('ok');
    const [file, ...others] = files;
    expect(others).toEqual([]);
    expect(file).toMatchObject({ controlRef: '1', messageType: 'WIDHDR_1' });
    // The file is the child of the header, the first document in the file.
    const head = documents.find((d) => d.messageType === 'WIDHDR_1');
    expect(file?.id).toBe(childId(head?.id ?? '', 'enveloped', 0));
    const text = contents[0] ?? '';
    expect(text).toBe(
      `STX=ANA:1+${SUPPLIER_CODE}:SPUR+${BUYER_CODE}:BUYER CO+261223:100000+1'` +
        "MHD=1+WIDHDR:1'WHH=F1'MTR=3'" +
        "MHD=2+WIDGET:1'WID=A'MTR=3'" +
        "MHD=3+WIDGET:1'WID=B'MTR=3'" +
        "MHD=4+WIDGET:1'WID=C'MTR=3'" +
        "MHD=5+WIDTLR:1'WID=T++3'MTR=3'" +
        "END=5'",
    );
    expect(await counter(w)).toBe(1n);

    // The inbound path reads it back: five documents in order, no issue.
    const reader = await parseWorld({
      grammars: GRAMMARS.map((g) => grammarRow(g)),
      partners: TRADACOMS_PARTNERS,
    });
    const parsed = await parseFile(reader, text);
    expect(parsed.failed).toEqual([]);
    expect(parsed.file).toMatchObject({ status: 'ok' });
    expect(parsed.documents.map((d) => [d.messageType, d.status, d.error])).toEqual([
      ['WIDHDR_1', 'queued', undefined],
      ['WIDGET_1', 'queued', undefined],
      ['WIDGET_1', 'queued', undefined],
      ['WIDGET_1', 'queued', undefined],
      ['WIDTLR_1', 'queued', undefined],
    ]);
    const trees = await Promise.all(parsed.documents.map((d) => treeOf(reader, d)));
    const byType = new Map(GRAMMARS.map((g) => [g.messageType, g]));
    const messages = trees.map((tree, i) => {
      const type = parsed.documents[i]?.messageType ?? '';
      const doc = byType.get(type);
      if (doc === undefined) throw new Error('no grammar');
      return { tree, grammar: loadGrammar(`tradacoms/${type}@1`, grammarSource([doc])).compiled };
    });
    const again = writeTradacoms(messages, TRADACOMS_SETTINGS, '1', {
      at: new Date('2026-12-23T10:00:00Z'),
    });
    expect(again.issues).toEqual([]);
    expect(Buffer.from(again.bytes).toString('latin1')).toBe(text);
  });

  it('Q-895 WP-703b AC2 the file is ordered header, details in output order, trailers in the profile order', async () => {
    const settings = {
      ...TRADACOMS_SETTINGS,
      file: { ...FILE, trailers: ['WIDVAT_1', 'WIDTLR_1'] },
    };
    const w = await world(
      () => ({
        outputs: [header('F1')],
        emitted: [trailer('T'), detail('A'), vat('120'), detail('B')],
      }),
      settings,
    );
    const { failed, files, contents } = await run(w);
    expect(failed).toEqual([]);
    expect(files).toHaveLength(1);
    expect(bodies(contents[0] ?? '')).toEqual(['WHH=F1', 'WID=A', 'WID=B', 'WVT=S+120', 'WID=T']);
  });

  it('Q-895 WP-703b AC8 without a file setting a group is written in output order as one transmission', async () => {
    const w = await world(
      () => ({ outputs: [trailer('T'), detail('A'), header('F1'), header('F2')] }),
      TRADACOMS_SETTINGS,
    );
    const { failed, files, contents } = await run(w);
    expect(failed).toEqual([]);
    expect(files).toHaveLength(1);
    expect(bodies(contents[0] ?? '')).toEqual(['WID=T', 'WID=A', 'WHH=F1', 'WHH=F2']);
    expect(segments(contents[0] ?? '').at(-1)).toBe('END=4');
  });

  it.each([
    ['missing its trailer', [header('F1'), detail('A')], 'WIDTLR_1', 'missing'],
    ['missing its header', [detail('A'), trailer('T')], 'WIDHDR_1', 'missing'],
    ['with two headers', [header('F1'), header('F2'), trailer('T')], 'WIDHDR_1', 'repeated'],
    ['with a trailer twice', [header('F1'), trailer('T'), trailer('U')], 'WIDTLR_1', 'repeated'],
  ])(
    'Q-895 WP-703b AC7 a group %s fails every document with SERIALIZE_INVALID before any number is taken',
    async (_name, outputs, messageType, problem) => {
      const w = await world(() => ({ outputs }));
      const { documents, files } = await run(w);
      expect(files).toEqual([]);
      expect(documents).toHaveLength(outputs.length);
      for (const doc of documents) {
        expect(doc).toMatchObject({
          status: 'error',
          error: { code: 'SERIALIZE_INVALID', details: { messageType, problem } },
        });
      }
      expect(await counter(w)).toBeNull();
      expect(await deliverJobs(w)).toEqual([]);
    },
  );

  it('Q-895 WP-703b AC9 a group whose header and details select different legs fails with CONFIG_INVALID naming both', async () => {
    const legs = [
      outLeg({ id: 'leg-header', seq: 1, messageType: 'WIDHDR_1' }),
      outLeg({ id: 'leg-rest', seq: 2, channelId: OUT_CHANNEL }),
    ];
    const w = await world(fiveMessages, WITH_FILE, legs);
    const { documents, files } = await run(w);
    expect(files).toEqual([]);
    for (const doc of documents) {
      expect(doc).toMatchObject({
        status: 'error',
        error: { code: 'CONFIG_INVALID', details: { legs: ['leg-header', 'leg-rest'] } },
      });
    }
    expect(await counter(w)).toBeNull();
  });

  it('REQ-ENG-015 WP-703b AC10 a single-document file still reaches delivery as before', async () => {
    const w = await world(() => ({ outputs: [detail('A')] }), TRADACOMS_SETTINGS);
    // Every queue message the process job sends; the job's own message is the first.
    const sent: string[] = ['process'];
    const { queue } = w.adapters;
    const counting: JobQueue = {
      send: (name, jobs, opts) => {
        sent.push(...jobs.map(() => name));
        return queue.send(name, jobs, opts);
      },
    };
    const deps = { ...w.deps, adapters: { ...w.deps.adapters, queue: counting } };
    const { id } = await receive(w, transmission([widget(1)]));
    const failed = await processJob(w, id, deps);
    const { documents, files, contents } = await readOutbound(w, id, failed);
    expect(failed).toEqual([]);
    expect(files.map((f) => f.id)).toEqual([childId(documents[0]?.id ?? '', 'enveloped', 0)]);
    expect(bodies(contents[0] ?? '')).toEqual(['WID=A']);
    expect(await deliverJobs(w)).toHaveLength(1);
    // REQ-ENG-015: at most three queue messages from arrival to delivery.
    expect(sent).toEqual(['process', 'deliver']);
    expect(sent.length).toBeLessThanOrEqual(3);
  });

  it('Q-895 WP-703b documents for two receiving partners form two files', async () => {
    const [buyer, supplier] = TRADACOMS_PARTNERS;
    const toSupplier = { ...detail('S'), toPartner: supplier?.code ?? '' };
    const profiles = [
      profile('p-tradacoms', TRADACOMS_SETTINGS),
      profile('p-supplier', TRADACOMS_SETTINGS, supplier?.id),
    ];
    const w = await world(
      () => ({ outputs: [detail('A'), toSupplier, detail('B')] }),
      TRADACOMS_SETTINGS,
      [outLeg()],
      profiles,
    );
    const { failed, files, contents } = await run(w);
    expect(failed).toEqual([]);
    expect(files.map((f) => f.toPartnerId).sort()).toEqual([buyer?.id, supplier?.id].sort());
    expect(contents.map(bodies).sort()).toEqual([['WID=A', 'WID=B'], ['WID=S']]);
  });
});
