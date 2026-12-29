// Retry, reprocess and resend.

import type { AcknowledgementSettings } from '@spur/domain';
import type { GrammarDocument } from '@spur/grammar';
import type { Artifact, CompiledConfig } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { MAX_CHUNK_DOCUMENTS } from '../../src/chunks.ts';
import { createRunFunctions, LEASE_SECONDS } from '../../src/index.ts';
import {
  ACK_997,
  ACK_LEG,
  acknowledge,
  ackWorld,
  demoSet,
  readAcks,
  segments,
  x12File,
} from '../acks/support.ts';
import { channel, scripted } from '../deliver/support.ts';
import { EDIFACT_SETTINGS, OUT_CHANNEL, outLeg, profile } from '../envelope/support.ts';
import {
  crashAfter,
  events,
  readObject,
  sweepExpiredLeases,
  TENANT,
  type World,
} from '../framework/support.ts';
import {
  artifact,
  BUYER,
  documentsOf,
  interchange,
  ordersMessage,
  PARTNERS,
  SUPPLIER,
  treeOf,
} from '../parse/support.ts';
import { chunkIds, MANY, SMALL } from '../receive/support.ts';
import { bundle, mappingSource, publish, ruleFor } from '../translate/support.ts';
import {
  ACTOR,
  atStage,
  descendants,
  type FlowWorld,
  filesIn,
  flowWorld,
  OTHER_CHANNEL,
  push,
  pushAndWork,
  runOf,
  work,
} from './support.ts';

const BROKEN = mappingSource("throw new Error('broken');");
/** A mapping whose output differs from the section 10 example. */
const FIXED = mappingSource("return order('FIXED-' + po);");

async function publishMapping(world: World, source: string): Promise<void> {
  const mapping = { ...(await bundle(source)), mappingVersionId: 'm1-v4', version: 4 };
  await publish(world, { mappingBundles: [mapping], translationRules: [ruleFor(mapping)] });
}

const routesWith = async (
  world: World,
  change: Partial<CompiledConfig['routes'][number]>,
): Promise<void> => {
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, { routes: routes.map((r) => ({ ...r, ...change })) });
};

const only = <T>(items: T[]): T => {
  expect(items).toHaveLength(1);
  return items[0] as T;
};

const orderNumbers = async (folder: string): Promise<string[]> =>
  Object.values(await filesIn(folder)).map((text) => JSON.parse(text).header.orderNumber);

const retry = async (world: FlowWorld, ...ids: string[]) => {
  const result = await world.runs.retryArtifacts(TENANT, ids, ACTOR);
  expect(result.run).toMatchObject({ trigger: 'retry' });
  return result;
};

describe('acknowledgements', () => {
  const always = { kind: 'x12-997', when: 'always', ta1: true } as const;
  const gone = { ...always, outboundLegId: BUYER };
  const acksOf = async (settings: AcknowledgementSettings, acks?: GrammarDocument[]) => {
    const world = await ackWorld(settings, { legs: [ACK_LEG] }, acks);
    const input = x12File([[demoSet('0001')], [demoSet('0002')]]);
    return { world, ...(await acknowledge(world, input)), runs: createRunFunctions(world.deps) };
  };
  const setAcknowledgement = async (world: World, acknowledgement: AcknowledgementSettings) => {
    const { partners } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      partners: partners.map((p) =>
        p.id === BUYER ? { ...p, attributes: { acknowledgement } } : p,
      ),
    });
  };

  it('section 8 REQ-ACK-002 a failed 997 and TA1 are retried through the corrected leg', async () => {
    const good = await acksOf({ ...always, outboundLegId: ACK_LEG.id });
    expect(good.contents).toHaveLength(3);
    const { world, id, documents, runs } = await acksOf(gone);
    expect(documents.map((d) => d.status)).toEqual(['error', 'error', 'error']);
    await setAcknowledgement(world, { ...always, outboundLegId: ACK_LEG.id });
    const ids = documents.map((d) => d.id);
    expect((await runs.retryArtifacts(TENANT, ids, ACTOR)).problems).toEqual([]);
    await work(world);

    const again = await readAcks(world, id);
    expect(again.documents.map((d) => d.status)).toEqual(['ok', 'ok', 'ok']);
    expect(again.files.map((f) => f.parentIds[0])).toEqual([id, id, id]);
    // Without the frames, whose control numbers follow the order of the jobs.
    expect(again.contents.map(segments)).toEqual(good.contents.map(segments));
  });

  it('section 8 an acknowledgement whose leg is still gone ends in error again', async () => {
    const { world, id, documents, runs } = await acksOf(gone);
    await runs.retryArtifacts(TENANT, [documents[1]?.id ?? ''], ACTOR);
    await work(world);
    expect((await readAcks(world, id)).documents[1]).toMatchObject({
      status: 'error',
      error: { code: 'CONFIG_INVALID', details: { outboundLegId: BUYER } },
    });
  });

  it('Q-279 an acknowledgement that could not be built has no tree and is refused', async () => {
    const structure = (ACK_997.structure ?? []).filter((n) => n.group === undefined);
    const { documents, runs } = await acksOf(always, [{ ...ACK_997, structure }]);
    const failed = documents.filter((d) => d.error?.code === 'GRAMMAR_INVALID');
    expect(failed).toHaveLength(2);
    const { problems } = await runs.retryArtifacts(TENANT, [failed[0]?.id ?? ''], ACTOR);
    expect(problems).toMatchObject([{ index: 0, code: 'CONFIG_INVALID' }]);
  });

  it('section 8 reprocessing the file supersedes its acknowledgements and makes new ones', async () => {
    const { world, id, documents, files, runs } = await acksOf(always);
    scripted(world, () => undefined);
    await publish(world, { channels: [channel({ id: OUT_CHANNEL, type: 'scripted' })] });
    await work(world);
    const { run, problems } = await runs.reprocessFiles(TENANT, [id], ACTOR);
    expect(problems).toEqual([]);
    for (const old of [...documents, ...files]) {
      expect((await artifact(world, old.id)).status).toBe('superseded');
    }
    await work(world);
    const branch = only((await documentsOf(world, id)).filter((a) => a.runId === run.id));
    expect((await readAcks(world, branch.id)).contents).toHaveLength(3);
  });
});

describe('retry of a file whose first attempt stored objects', () => {
  const LONGER = mappingSource("return order('A-MUCH-LONGER-NUMBER-' + po);");
  const TWO = interchange([ordersMessage('1'), ordersMessage('2')]);

  /** Runs the queues until the failing jobs have used up their receives. */
  const exhaust = async (world: FlowWorld) => {
    for (let i = 0; i < 5; i++) {
      await work(world);
      world.adapters.clock.advanceSeconds(LEASE_SECONDS * 2);
    }
  };
  /** Pushes a file whose job fails at this store call until the file is in `error`. */
  const failAt = async (world: FlowWorld, port: 'tracking' | 'queue', body = TWO) => {
    const { tracking, queue } = world.adapters;
    const { id } = await push(world, body);
    const spy =
      port === 'tracking'
        ? vi.spyOn(tracking, 'writeChildGroups').mockRejectedValue(new Error('down'))
        : vi.spyOn(queue, 'send').mockRejectedValue(new Error('down'));
    await exhaust(world);
    spy.mockRestore();
    const file = await artifact(world, id);
    expect(file).toMatchObject({ status: 'error', error: { code: 'INTERNAL' } });
    return file;
  };
  const expectReadable = async (world: FlowWorld, artifacts: Artifact[]) => {
    for (const a of artifacts) if (a.tree !== undefined) await treeOf(world, a);
  };

  it('section 8 Q-279 the retry delivers the current configuration and every tree can be read', async () => {
    const world = await flowWorld();
    const file = await failAt(world, 'tracking');
    await publishMapping(world, LONGER);
    const { run } = await retry(world, file.id);
    await work(world);

    const all = await descendants(world, file.id);
    expect(all).toHaveLength(6);
    await expectReadable(world, all);
    for (const { tree, blob, stage } of all) {
      if (stage !== 'sent') expect(tree?.key).toContain(`/${file.id}/${run.id}/0.cdx`);
      else expect(blob?.key).toContain(`/${run.id}/`);
    }
    expect((await orderNumbers(world.folders.out)).sort()).toEqual([
      'A-MUCH-LONGER-NUMBER-PO-1',
      'A-MUCH-LONGER-NUMBER-PO-2',
    ]);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 7, error: 0 },
    });
    expect((await events(world, file.id)).map((e) => e.code)).not.toContain('RETRY_KEPT_ARTIFACTS');
  });

  it('REQ-ENG-005 a crash inside the retry finds the objects of the same retry', async () => {
    const world = await flowWorld();
    const file = await failAt(world, 'tracking');
    await publishMapping(world, LONGER);
    const { run } = await retry(world, file.id);
    await work(world, crashAfter(world, 'blobs.put', 3).deps);
    const put = vi.spyOn(world.adapters.blobs, 'put');
    world.adapters.clock.advanceSeconds(LEASE_SECONDS * 2);
    await sweepExpiredLeases(world);
    await work(world);
    const all = await descendants(world, file.id);
    expect(all).toHaveLength(6);
    await expectReadable(world, all);
    expect(put.mock.calls.length).toBeGreaterThan(0);
    for (const [key] of put.mock.calls) expect(key).toContain(run.id);
    expect((await orderNumbers(world.folders.out)).sort()).toEqual([
      'A-MUCH-LONGER-NUMBER-PO-1',
      'A-MUCH-LONGER-NUMBER-PO-2',
    ]);
    expect((await events(world, file.id)).map((e) => e.code)).not.toContain('RETRY_KEPT_ARTIFACTS');
  });

  it('Q-279 a retry that keeps documents of the failed attempt says so', async () => {
    const world = await flowWorld();
    const file = await failAt(world, 'queue');
    await publishMapping(world, LONGER);
    await retry(world, file.id);
    await work(world);
    const all = await descendants(world, file.id);
    await expectReadable(world, all);
    expect((await orderNumbers(world.folders.out)).sort()).toEqual(['PO-1', 'PO-2']);
    expect(
      (await events(world, file.id)).find((e) => e.code === 'RETRY_KEPT_ARTIFACTS'),
    ).toMatchObject({ level: 'warn', data: { count: 2 } });
  });

  it('section 8 a document retried twice is sent with the configuration of the second retry', async () => {
    const world = await flowWorld({ mapping: BROKEN });
    const { id } = only(await documentsOf(world, (await pushAndWork(world, SMALL)).id));
    await publishMapping(world, FIXED);
    await retry(world, id);
    const { tracking } = world.adapters;
    const down = vi.spyOn(tracking, 'writeChildGroups').mockRejectedValue(new Error('down'));
    await exhaust(world);
    down.mockRestore();
    expect((await artifact(world, id)).status).toBe('error');

    await publishMapping(world, LONGER);
    await retry(world, id);
    await work(world);
    expect(await artifact(world, id)).toMatchObject({ status: 'ok' });
    await expectReadable(world, await descendants(world, id));
    expect(await orderNumbers(world.folders.out)).toEqual(['A-MUCH-LONGER-NUMBER-PO-1']);
  });
});

describe('control numbers of the file itself', () => {
  const CODE = 'DUPLICATE_CONTROL_NUMBER';
  const withPolicy = (duplicateControlNumberPolicy: 'error' | 'warn') =>
    PARTNERS.map((p) => ({ ...p, attributes: { duplicateControlNumberPolicy } }));
  const codes = async (world: World, id: string) => (await events(world, id)).map((e) => e.code);

  it('REQ-ENV-004 Q-278 a retried document does not repeat its own numbers', async () => {
    const world = await flowWorld({ partners: withPolicy('error') });
    const { grammars } = await world.adapters.configSnapshots.current(TENANT);
    const stricter = grammars.map((g) => ({
      ...g,
      body: JSON.parse(
        JSON.stringify(g.body).replace(/("id":"1004"[^}]*?"max":)\d+/, (_, head) => `${head}3`),
      ),
    }));
    await publish(world, { grammars: stricter });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    expect(failed.error?.code).toBe('FIELD_INVALID');
    await publish(world, { grammars });
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok' });
    expect(await codes(world, failed.id)).not.toContain(CODE);
  });

  it('REQ-ENV-004 Q-278 a retried file does not repeat its own numbers', async () => {
    const world = await flowWorld({ partners: withPolicy('error') });
    const { id } = await push(world, SMALL);
    const { tracking } = world.adapters;
    const down = vi.spyOn(tracking, 'writeChildGroups').mockRejectedValue(new Error('down'));
    for (let i = 0; i < 5; i++) {
      await work(world);
      world.adapters.clock.advanceSeconds(LEASE_SECONDS * 2);
    }
    down.mockRestore();
    expect(await artifact(world, id)).toMatchObject({ error: { code: 'INTERNAL' } });
    await retry(world, id);
    await work(world);
    expect(await artifact(world, id)).toMatchObject({ status: 'ok' });
    expect(await codes(world, id)).not.toContain(CODE);
  });

  it.each(['error', 'warn'] as const)(
    'REQ-ENV-004 Q-278 a file reprocessed twice under policy %s does not repeat its own numbers',
    async (policy) => {
      const world = await flowWorld({ partners: withPolicy(policy) });
      let { id } = await pushAndWork(world, SMALL);
      for (let i = 0; i < 2; i++) {
        const { run } = await world.runs.reprocessFiles(TENANT, [id], ACTOR);
        await work(world);
        const branch = only((await documentsOf(world, id)).filter((a) => a.runId === run.id));
        expect(branch).toMatchObject({ status: 'ok' });
        expect(await codes(world, branch.id)).toEqual(['REPROCESSED']);
        id = branch.id;
      }
      expect(await orderNumbers(world.folders.out)).toHaveLength(3);
    },
  );

  it('REQ-ENV-004 a refused message number is checked again by a retry, with the current policy', async () => {
    const world = await flowWorld({ partners: withPolicy('error') });
    // The same message number twice in one interchange.
    const file = await pushAndWork(world, interchange([ordersMessage('1'), ordersMessage('1')]));
    const failed = only((await documentsOf(world, file.id)).filter((d) => d.status === 'error'));
    expect(failed.error?.code).toBe(CODE);
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({
      status: 'error',
      stage: 'parsed',
      error: { code: CODE },
    });
    await publish(world, { partners: withPolicy('warn') });
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok' });
    expect(await codes(world, failed.id)).toContain(CODE);
  });
});

describe('the name of a passthrough file', () => {
  const profiles = { envelopeProfiles: [profile('p', EDIFACT_SETTINGS)] };

  it('REQ-CH-001 Q-267 a retried document and a resend keep the original name', async () => {
    const world = await flowWorld({ config: profiles });
    await routesWith(world, { mode: 'passthrough', outbound: [] });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    await routesWith(world, { outbound: [outLeg()] });
    await retry(world, failed.id);
    await work(world);
    expect(Object.keys(await filesIn(world.folders.out))).toEqual(['orders.edi']);

    const sent = only(await documentsOf(world, failed.id));
    await world.runs.resendFiles(TENANT, [sent.id], OTHER_CHANNEL, ACTOR);
    await work(world);
    expect(Object.keys(await filesIn(world.folders.other))).toEqual(['orders.edi']);
  });

  it('REQ-CH-001 Q-267 a retried document of a file of two has no original name', async () => {
    const world = await flowWorld({ config: profiles });
    await routesWith(world, { mode: 'passthrough', outbound: [] });
    const file = await pushAndWork(world, interchange([ordersMessage('1'), ordersMessage('2')]));
    const [first] = await documentsOf(world, file.id);
    await routesWith(world, { outbound: [outLeg()] });
    await retry(world, first?.id ?? '');
    await work(world);
    const sent = only(await documentsOf(world, first?.id ?? ''));
    expect(Object.keys(await filesIn(world.folders.out))).toEqual([sent.id]);
  });
});

describe('retry', () => {
  it('section 8 AC3 AC9 a mapping error is retried at translate without parsing again', async () => {
    const world = await flowWorld({ mapping: BROKEN });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    expect(failed).toMatchObject({ status: 'error', error: { code: 'MAPPING_ERROR' } });
    await publishMapping(world, FIXED);

    world.jobs.length = 0;
    const { run, problems } = await retry(world, failed.id);
    expect(problems).toEqual([]);
    expect(run).toMatchObject({ status: 'running' });
    expect(run).not.toHaveProperty('open');
    expect(world.jobs).toMatchObject([
      {
        queue: 'process',
        job: { artifactId: failed.id, stage: 'parsed', runId: run.id, attempt: 0 },
      },
    ]);
    expect(await filesIn(world.folders.out)).toEqual({});

    await work(world);
    const done = await artifact(world, failed.id);
    expect(done).toMatchObject({
      status: 'ok',
      stage: 'parsed',
      runId: run.id,
      mappingVersionId: 'm1-v4',
      tree: failed.tree,
    });
    expect(done).not.toHaveProperty('error');
    expect(await orderNumbers(world.folders.out)).toEqual(['FIXED-PO-1']);
    const below = await descendants(world, failed.id);
    expect(below.map((a) => [a.stage, a.status, a.runId])).toEqual([
      ['translated', 'ok', run.id],
      ['sent', 'ok', run.id],
    ]);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 3, error: 0 },
    });
    // The first run keeps what happened in it (CR-031).
    expect(await runOf(world, file.runId)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 1, error: 1 },
    });
    expect((await events(world, failed.id)).find((e) => e.code === 'RETRIED')).toMatchObject({
      data: { previousRunId: file.runId, actor: ACTOR },
    });
  });

  it('REQ-SCR-009 a retried mapping sees the same envelope as the first run', async () => {
    const body = (fail: string) =>
      mappingSource(`${fail}
    const { sender, receiver, controlRef, test } = ctx.envelope;
    return order([sender?.value, receiver?.value, controlRef, test].join('/'));`);
    const plain = await flowWorld({ mapping: body('') });
    await pushAndWork(plain, SMALL);
    const expected = await orderNumbers(plain.folders.out);
    expect(expected[0]).toContain('SPURBUYER/SPURSUPPLIER');

    const world = await flowWorld({ mapping: body("if (po) throw new Error('broken');") });
    const file = await pushAndWork(world, SMALL);
    await publishMapping(world, body(''));
    await retry(world, only(await documentsOf(world, file.id)).id);
    await work(world);
    expect(await orderNumbers(world.folders.out)).toEqual(expected);
  });

  it('section 8 a retry that fails or skips again ends its document that way', async () => {
    const world = await flowWorld({ mapping: BROKEN });
    const file = await pushAndWork(world, SMALL);
    const { id } = only(await documentsOf(world, file.id));
    const again = await retry(world, id);
    await work(world);
    expect(await artifact(world, id)).toMatchObject({
      status: 'error',
      error: { code: 'MAPPING_ERROR' },
    });
    expect(await runOf(world, again.run.id)).toMatchObject({ status: 'error' });

    await publishMapping(world, mappingSource("return ctx.skip('not needed');"));
    const skipped = await retry(world, id);
    await work(world);
    expect(await artifact(world, id)).toMatchObject({ status: 'discarded' });
    expect((await events(world, id)).at(-1)).toMatchObject({
      code: 'SKIPPED',
      message: 'not needed',
    });
    expect(await runOf(world, skipped.run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 0, error: 0 },
    });
  });

  it('Q-266 AC3a a file with an unknown partner is parsed whole after the partner is added', async () => {
    const buyer = PARTNERS.filter((p) => p.id === BUYER);
    const world = await flowWorld({ partners: buyer });
    const file = await pushAndWork(world, interchange([ordersMessage('1'), ordersMessage('2')]));
    expect(file).toMatchObject({ status: 'error', error: { code: 'PARTNER_UNKNOWN' } });
    await publish(world, { partners: PARTNERS });
    const { run } = await retry(world, file.id);
    await work(world);
    const documents = await documentsOf(world, file.id);
    expect(documents.map((d) => [d.status, d.toPartnerId])).toEqual([
      ['ok', SUPPLIER],
      ['ok', SUPPLIER],
    ]);
    expect((await orderNumbers(world.folders.out)).sort()).toEqual(['PO-1', 'PO-2']);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 7, error: 0 },
    });
  });

  it('Q-279 a document that did not parse is parsed again, never translated as it is', async () => {
    const world = await flowWorld();
    const bad = ordersMessage('2').replace("UNT+9+2'", "UNT+8+2'");
    const file = await pushAndWork(world, interchange([ordersMessage('1'), bad]));
    const failed = only((await documentsOf(world, file.id)).filter((d) => d.status === 'error'));
    expect(failed.error?.code).toBe('ENVELOPE_INVALID');
    world.jobs.length = 0;
    await retry(world, failed.id);
    expect(world.jobs).toMatchObject([{ job: { stage: 'received' } }]);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({
      status: 'error',
      stage: 'parsed',
      error: failed.error,
    });
    expect(await orderNumbers(world.folders.out)).toEqual(['PO-1']);
  });

  it('Q-279 a document whose grammar was corrected parses, translates and is sent', async () => {
    const world = await flowWorld();
    const config = await world.adapters.configSnapshots.current(TENANT);
    const stricter = config.grammars.map((g) => {
      if (g.messageType !== 'ORDERS_D96A') return g;
      const text = JSON.stringify(g.body).replace(
        /("id":"1004"[^}]*?"max":)\d+/,
        (_, head) => `${head}3`,
      );
      return { ...g, body: JSON.parse(text) };
    });
    expect(stricter).not.toEqual(config.grammars);
    await publish(world, { grammars: stricter });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    expect(failed).toMatchObject({ status: 'error', error: { code: 'FIELD_INVALID' } });

    await publish(world, { grammars: config.grammars });
    const { run } = await retry(world, failed.id);
    await work(world);
    const done = await artifact(world, failed.id);
    expect(done).toMatchObject({ status: 'ok', stage: 'parsed', messageType: 'ORDERS_D96A' });
    expect(done.tree?.key).toContain(`${failed.id}/${run.id}`);
    expect((await treeOf(world, done)).rec).toBe('ORDERS_D96A');
    expect(await orderNumbers(world.folders.out)).toEqual(['PO-1']);
  });

  it('section 8 a document without an outbound leg is retried at envelope alone', async () => {
    const world = await flowWorld();
    await routesWith(world, { outbound: [] });
    const file = await pushAndWork(world, SMALL);
    const failed = only(atStage(await descendants(world, file.id), 'translated'));
    expect(failed).toMatchObject({ status: 'error', error: { code: 'NO_OUTBOUND_LEG' } });
    await routesWith(world, { outbound: [outLeg()] });
    const open = vi.spyOn(world.adapters.scripts, 'open');
    await retry(world, failed.id);
    await work(world);
    expect(open).not.toHaveBeenCalled();
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok', stage: 'translated' });
    expect(await orderNumbers(world.folders.out)).toEqual(['PO-1']);
  });

  it('section 8 a passthrough document is retried at envelope', async () => {
    const world = await flowWorld();
    await routesWith(world, { mode: 'passthrough', outbound: [] });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    expect(failed).toMatchObject({ stage: 'parsed', error: { code: 'NO_OUTBOUND_LEG' } });
    await routesWith(world, { outbound: [outLeg()] });
    await retry(world, failed.id);
    await work(world);
    // No envelope profile is configured, so the envelope step was reached and nothing was parsed.
    expect(await artifact(world, failed.id)).toMatchObject({
      status: 'error',
      stage: 'parsed',
      error: { code: 'CONFIG_INVALID' },
    });
  });

  it('section 8 WP-306b a retried document of a per-run leg is merged when the retry run ends', async () => {
    const world = await flowWorld();
    await routesWith(world, { outbound: [] });
    const file = await pushAndWork(world, SMALL);
    const failed = only(atStage(await descendants(world, file.id), 'translated'));
    await routesWith(world, { outbound: [outLeg({ mergePolicy: { kind: 'per-run' } })] });
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok', stage: 'translated' });
    const sent = Object.values(await filesIn(world.folders.out));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0] ?? '')).toHaveLength(1);
  });

  it('section 8 a failed delivery is retried at deliver', async () => {
    const world = await flowWorld();
    const { channels } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, { channels: channels.filter((c) => c.direction === 'in') });
    const file = await pushAndWork(world, SMALL);
    const failed = only(atStage(await descendants(world, file.id), 'enveloped'));
    expect(failed).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
    await publish(world, { channels });
    world.jobs.length = 0;
    await retry(world, failed.id);
    expect(world.jobs).toMatchObject([{ queue: 'deliver', job: { stage: 'enveloped' } }]);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok', stage: 'sent' });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });

  it('Q-259 a retried chunk artifact sends that chunk only', async () => {
    const world = await flowWorld({ partners: [] });
    const { id } = await pushAndWork(
      world,
      interchange(Array.from({ length: MANY }, (_, i) => ordersMessage(`${i + 1}`))),
    );
    const [, second = ''] = chunkIds(id);
    const chunk = await artifact(world, second);
    expect(chunk).toMatchObject({ status: 'error', error: { code: 'PARTNER_UNKNOWN' } });
    world.jobs.length = 0;
    const { run } = await retry(world, second);
    const { offset, length } = chunk.blob ?? {};
    expect(world.jobs).toMatchObject([
      {
        queue: 'process',
        job: { artifactId: second, runId: run.id, chunk: { index: 1, offset, length } },
      },
    ]);
    // No mapping runs, which keeps this fast.
    await publish(world, { partners: PARTNERS, translationRules: [] });
    await work(world);
    const documents = await documentsOf(world, second);
    expect(documents).toHaveLength(500);
    expect(new Set(documents.map((d) => d.tree?.key.split(`/${id}/`)[1]))).toEqual(
      new Set([`${run.id}/1.cdx`]),
    );
    // The retry parses a whole middle chunk of 500 documents, which is the point of the test: 0.9 s
    // here, 16 s on a loaded CI runner under coverage, near the 20 s default.
  }, 45_000);

  it('Q-259 a document of a chunk is retried from the file its chunk was cut from', async () => {
    const world = await flowWorld();
    // Every document fails before its mapping would run.
    await publish(world, { translationRules: [] });
    // Two chunks: the second is cut at a non-zero offset of the file and holds three documents, so
    // the retried one is neither the first nor the last of its chunk. Every further document only
    // adds time: on a loaded CI runner 1,200 of them took more than 30 s.
    const { id } = await pushAndWork(
      world,
      interchange(
        Array.from({ length: MAX_CHUNK_DOCUMENTS + 3 }, (_, i) => ordersMessage(`${i + 1}`)),
      ),
    );
    const documents = await documentsOf(world, chunkIds(id)[1] ?? '');
    expect(documents).toHaveLength(3);
    const failed = documents[1] as Artifact;
    expect(failed.error?.code).toBe('NO_TRANSLATION');
    await publishMapping(world, FIXED);
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok' });
    expect(await orderNumbers(world.folders.out)).toEqual([`FIXED-PO-${MAX_CHUNK_DOCUMENTS + 2}`]);
  }, 30_000);

  it('REQ-ENG-001 REQ-API-004 AC6 an artifact not in error is reported and stays as it is', async () => {
    const world = await flowWorld({ mapping: BROKEN });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    const unknown = crypto.randomUUID();
    const { problems, run } = await retry(world, file.id, failed.id, unknown, failed.id);
    expect(problems).toEqual([
      { index: 0, id: file.id, code: 'ILLEGAL_TRANSITION', message: expect.any(String) },
      { index: 2, id: unknown, code: 'NOT_FOUND', message: expect.any(String) },
    ]);
    expect(await artifact(world, file.id)).toEqual(file);
    expect(await runOf(world, run.id)).toMatchObject({ counts: { pending: 1 } });
    const { tracking } = world.adapters;
    await expect(
      tracking.transitionStatus(TENANT, file.id, { from: 'ok', to: 'queued' }),
    ).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
  });

  it('CR-031 a bulk run in which nothing starts completes at once', async () => {
    const world = await flowWorld();
    const { run, problems } = await retry(world, crypto.randomUUID());
    expect(problems).toHaveLength(1);
    expect(run).toMatchObject({ status: 'ok' });
  });

  it('section 8 a retry whose job cannot be sent leaves the artifact in error', async () => {
    const world = await flowWorld({ mapping: BROKEN });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    vi.spyOn(world.adapters.queue, 'send').mockRejectedValueOnce(new Error('queue down'));
    const { run, problems } = await retry(world, failed.id);
    expect(problems).toEqual([
      { index: 0, id: failed.id, code: 'INTERNAL', message: 'The item could not be started' },
    ]);
    expect(run).toMatchObject({ status: 'error' });
    expect(await artifact(world, failed.id)).toMatchObject({
      status: 'error',
      error: failed.error,
    });
    await publishMapping(world, FIXED);
    await retry(world, failed.id);
    await work(world);
    expect(await artifact(world, failed.id)).toMatchObject({ status: 'ok' });
  });

  it('REQ-SEC-001 another tenant cannot retry an artifact', async () => {
    const world = await flowWorld({ mapping: BROKEN });
    const file = await pushAndWork(world, SMALL);
    const failed = only(await documentsOf(world, file.id));
    const other = '01900000-0000-7000-8000-0000000000ff';
    const { problems } = await world.runs.retryArtifacts(other, [failed.id], ACTOR);
    expect(problems).toMatchObject([{ code: 'NOT_FOUND' }]);
    expect(await artifact(world, failed.id)).toEqual(failed);
  });
});

describe('reprocess', () => {
  const statuses = (artifacts: Artifact[]) => [...new Set(artifacts.map((a) => a.status))];
  const reprocess = (world: FlowWorld, ...ids: string[]) =>
    world.runs.reprocessFiles(TENANT, ids, ACTOR);
  /** The file artifacts a reprocess made of a file, oldest first. */
  const branches = async (world: World, id: string, run: { id: string }) =>
    (await documentsOf(world, id)).filter((a) => a.kind === 'file' && a.runId === run.id);

  it('REQ-ENG-001 AC4 AC9 the old branch is superseded and the new one has the current configuration', async () => {
    const world = await flowWorld();
    const file = await pushAndWork(world, interchange([ordersMessage('1'), ordersMessage('2')]));
    const old = await descendants(world, file.id);
    expect(old).toHaveLength(6);
    await publishMapping(world, FIXED);

    const { run, problems } = await reprocess(world, file.id);
    expect(problems).toEqual([]);
    expect(run).toMatchObject({ trigger: 'reprocess', status: 'running' });
    expect(statuses(await Promise.all(old.map((a) => artifact(world, a.id))))).toEqual([
      'superseded',
    ]);
    expect(await artifact(world, file.id)).toMatchObject({
      status: 'superseded',
      runId: file.runId,
    });
    const branch = only(await branches(world, file.id, run));
    expect(branch).toMatchObject({
      stage: 'received',
      status: 'queued',
      filename: 'orders.edi',
      blob: { key: file.blob?.key },
    });
    expect((await events(world, branch.id))[0]).toMatchObject({
      code: 'REPROCESSED',
      data: { fileId: file.id, actor: ACTOR },
    });

    await work(world);
    const fresh = await descendants(world, branch.id);
    expect(fresh).toHaveLength(6);
    expect(statuses(fresh)).toEqual(['ok']);
    expect(new Set([...fresh, ...old].map((a) => a.id)).size).toBe(12);
    expect((await orderNumbers(world.folders.out)).sort()).toEqual([
      'FIXED-PO-1',
      'FIXED-PO-2',
      'PO-1',
      'PO-2',
    ]);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 7, error: 0 },
    });
    expect(await runOf(world, file.runId)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 7, error: 0 },
    });
  });

  it('section 8 a file in error and a file reprocessed before can be reprocessed', async () => {
    const world = await flowWorld({ partners: [] });
    const file = await pushAndWork(world, SMALL);
    expect(file.status).toBe('error');
    await publish(world, { partners: PARTNERS });
    const first = await reprocess(world, file.id);
    await work(world);
    const second = await reprocess(world, file.id);
    expect(second.problems).toEqual([]);
    await work(world);
    const [one, two] = [
      only(await branches(world, file.id, first.run)),
      only(await branches(world, file.id, second.run)),
    ];
    expect([one.status, two.status]).toEqual(['superseded', 'ok']);
    expect(statuses(await descendants(world, one.id))).toEqual(['superseded']);
    expect(statuses(await descendants(world, two.id))).toEqual(['ok']);
  });

  it('Q-259 a file of several chunks fans out again', async () => {
    const world = await flowWorld({ partners: [] });
    const file = await pushAndWork(
      world,
      interchange(Array.from({ length: MANY }, (_, i) => ordersMessage(`${i + 1}`))),
    );
    expect((await reprocess(world, chunkIds(file.id)[0] ?? '')).problems).toMatchObject([
      { code: 'CONFIG_INVALID' },
    ]);
    const { run } = await reprocess(world, file.id);
    await work(world);
    const old = await Promise.all(chunkIds(file.id).map((id) => artifact(world, id)));
    expect(statuses(old)).toEqual(['superseded']);
    const branch = only(await branches(world, file.id, run));
    expect((await documentsOf(world, branch.id)).map((c) => c.id).sort()).toEqual(
      chunkIds(branch.id).sort(),
    );
  });

  it('Q-279 a file that is still being processed is refused and nothing changes', async () => {
    const world = await flowWorld();
    const file = await pushAndWork(world, SMALL);
    const before = await descendants(world, file.id);
    const sent = only(atStage(before, 'sent'));
    await world.runs.resendFiles(TENANT, [sent.id], undefined, ACTOR);
    const document = only(atStage(before, 'parsed'));
    const { problems } = await reprocess(world, file.id, document.id);
    expect(problems).toMatchObject([
      { index: 0, code: 'CONFLICT' },
      { index: 1, code: 'CONFIG_INVALID' },
    ]);
    expect(await artifact(world, file.id)).toEqual(file);
    expect(await artifact(world, document.id)).toEqual(document);
  });

  it('REQ-ENG-004 two reprocesses of one file at the same time start it once', async () => {
    const world = await flowWorld();
    const file = await pushAndWork(world, SMALL);
    const results = await Promise.all([reprocess(world, file.id), reprocess(world, file.id)]);
    expect(results.flatMap((r) => r.problems)).toMatchObject([{ code: 'CONFLICT' }]);
    await work(world);
    expect(await orderNumbers(world.folders.out)).toEqual(['PO-1', 'PO-1']);
    for (const { run } of results) expect((await runOf(world, run.id)).status).toBe('ok');
  });

  it('CR-031 a reprocess whose job cannot be sent leaves nothing queued and can be repeated', async () => {
    const world = await flowWorld();
    const file = await pushAndWork(world, SMALL);
    vi.spyOn(world.adapters.queue, 'send').mockRejectedValueOnce(new Error('queue down'));
    const { run, problems } = await reprocess(world, file.id);
    expect(problems).toHaveLength(1);
    expect(await runOf(world, run.id)).toMatchObject({ status: 'ok', counts: { pending: 0 } });
    expect((await reprocess(world, file.id)).problems).toEqual([]);
    await work(world);
    expect(await orderNumbers(world.folders.out)).toEqual(['PO-1', 'PO-1']);
  });
});

describe('resend', () => {
  it('section 8 AC5 AC9 the same bytes go out again as a new delivery', async () => {
    const world = await flowWorld();
    const file = await pushAndWork(world, SMALL);
    const sent = only(atStage(await descendants(world, file.id), 'sent'));
    const history = await events(world, sent.id);

    const { run, problems } = await world.runs.resendFiles(TENANT, [sent.id], undefined, ACTOR);
    expect(problems).toEqual([]);
    expect(run).toMatchObject({ trigger: 'resend', status: 'running' });
    await world.runs.resendFiles(TENANT, [sent.id], OTHER_CHANNEL, ACTOR);
    await work(world);

    const original = await readObject(world, sent.blob?.key ?? '');
    expect(Object.values(await filesIn(world.folders.out))).toEqual([original, original]);
    expect(Object.values(await filesIn(world.folders.other))).toEqual([original]);
    const deliveries = await documentsOf(world, sent.id);
    expect(deliveries).toHaveLength(2);
    for (const delivery of deliveries) {
      expect(delivery).toMatchObject({ stage: 'sent', status: 'ok', blob: sent.blob });
      expect((await events(world, delivery.id)).map((e) => e.code)).toEqual(['RESENT', 'SENT']);
    }
    expect(await artifact(world, sent.id)).toEqual(sent);
    expect(await events(world, sent.id)).toEqual(history);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 1, error: 0 },
    });
  });

  it('section 8 only sent files are sent again, on an outbound channel', async () => {
    const world = await flowWorld();
    const file = await pushAndWork(world, SMALL);
    const { problems } = await world.runs.resendFiles(TENANT, [file.id], undefined, ACTOR);
    expect(problems).toMatchObject([{ index: 0, code: 'CONFIG_INVALID' }]);
    const sent = only(atStage(await descendants(world, file.id), 'sent'));
    await expect(
      world.runs.resendFiles(TENANT, [sent.id], file.channelId, ACTOR),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(world.runs.resendFiles(TENANT, [], undefined, ACTOR)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });
});
