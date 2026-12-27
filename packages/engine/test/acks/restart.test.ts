// WP-715: a generated acknowledgement writes its grammar record into the chunk object at
// `translated`, as a translated output does (SPEC-Q-540), and a restart reads it.
import type { GrammarDocument } from '@spur/grammar';
import type { Artifact } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { CdxWriter, readCdxIndex } from '../../src/cdx/index.ts';
import { createRunFunctions } from '../../src/index.ts';
import { readAll } from '../../src/read-all.ts';
import { TENANT, type World } from '../framework/support.ts';
import { BUYER, grammarRow } from '../parse/support.ts';
import { ACTOR, work } from '../runs/support.ts';
import { publish } from '../translate/support.ts';
import { ACK_997, ACK_LEG, acknowledge, ackWorld, demoSet, readAcks, x12File } from './support.ts';

/** DEMO_997 at version 2 with ZGR01 and ZGR02 the other way round. */
const ACK_997_V2: GrammarDocument = {
  ...ACK_997,
  version: 2,
  records: {
    ...ACK_997.records,
    ZGR: { fields: [...(ACK_997.records?.ZGR?.fields ?? [])].reverse() },
  },
};

/** A 997 whose leg is gone, so it stops in error at `translated` (REQ-ACK-002). */
async function failedAck(): Promise<{ world: World; inboundId: string; ack: Artifact }> {
  const world = await ackWorld({ kind: 'x12-997', when: 'always', outboundLegId: BUYER });
  const { id, documents } = await acknowledge(world, x12File([[demoSet('0001')]]));
  const [ack] = documents;
  if (ack === undefined) throw new Error('one acknowledgement expected');
  expect(ack).toMatchObject({
    stage: 'translated',
    messageType: '997',
    status: 'error',
    error: { code: 'CONFIG_INVALID' },
  });
  return { world, inboundId: id, ack };
}

/** Points the settings at a leg that exists and publishes DEMO_997 version 2 for the tenant. */
async function repair(world: World): Promise<void> {
  const config = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    partners: config.partners.map((p) =>
      p.id === BUYER
        ? {
            ...p,
            attributes: {
              acknowledgement: { kind: 'x12-997', when: 'always', outboundLegId: ACK_LEG.id },
            },
          }
        : p,
    ),
    routes: config.routes.map((r) => ({ ...r, outbound: [...r.outbound, ACK_LEG] })),
    grammars: [...config.grammars, grammarRow(ACK_997_V2, TENANT)],
  });
}

/** Retries the acknowledgement and returns the 997 it sends. */
async function retried(world: World, inboundId: string, ack: Artifact): Promise<string> {
  const { problems } = await createRunFunctions(world.deps).retryArtifacts(TENANT, [ack.id], ACTOR);
  expect(problems).toEqual([]);
  await work(world);
  const { documents, contents } = await readAcks(world, inboundId);
  expect(documents.map((d) => [d.id, d.status])).toEqual([[ack.id, 'ok']]);
  expect(contents).toHaveLength(1);
  return contents[0] ?? '';
}

/** The kinds and artifact ids of the records of the chunk object a stored tree is in. */
async function layoutOf(world: World, document: Artifact): Promise<string[]> {
  const key = document.tree?.key ?? '';
  const index = readCdxIndex(await readAll(await world.adapters.blobs.get(key)));
  return index.map((e) => `${e.kind}:${e.artifactId}`);
}

/** Runs `fn` while chunk objects are written as before WP-715: no grammar record. */
async function inOldLayout<T>(fn: () => Promise<T>): Promise<T> {
  const append = CdxWriter.prototype.append;
  const spy = vi.spyOn(CdxWriter.prototype, 'append').mockImplementation(function (
    this: CdxWriter,
    kind,
    artifactId,
    body,
  ) {
    const keys = typeof body === 'object' && body !== null ? Object.keys(body) : [];
    if (kind === 'output' && keys.length === 1 && keys[0] === 'grammar') return -1;
    return append.call(this, kind, artifactId, body);
  });
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

describe('WP-715 the grammar record of a generated acknowledgement', () => {
  it('REQ-ENG-005 SPEC-Q-540 AC2 a generated 997 writes its grammar record right after its tree', async () => {
    const { world, ack } = await failedAck();
    const layout = await layoutOf(world, ack);
    const at = layout.indexOf(`output:${ack.id}`);
    expect(layout.slice(at, at + 2)).toEqual([`output:${ack.id}`, `output:${ack.id}`]);
  });

  it('REQ-ENG-005 AC2 a 997 restarted at translated reads its grammar record: version 1 after version 2 is published', async () => {
    const { world, inboundId, ack } = await failedAck();
    await repair(world);
    const text = await retried(world, inboundId, ack);
    expect(text).toContain('~ST*997*');
    // DEMO_997@1, the grammar the tree was checked with, not the newer version 2.
    expect(text).toContain('~ZGR*ZZ*11~');
  });

  it('REQ-ENG-005 AC2 a 997 in a chunk object written before WP-715 still restarts, with the lookup', async () => {
    const { world, inboundId, ack } = await inOldLayout(failedAck);
    const layout = await layoutOf(world, ack);
    expect(layout.filter((r) => r === `output:${ack.id}`)).toHaveLength(1);
    await repair(world);
    const text = await retried(world, inboundId, ack);
    // As before WP-715: the transaction set lookup finds the newest grammar, version 2.
    expect(text).toContain('~ZGR*11*ZZ~');
  });
});
