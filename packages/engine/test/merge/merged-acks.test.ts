// WP-306b, WP-308: acknowledgements on a merging leg. The flush writes each member with the grammar
// the envelope step wrote it with: an acknowledgement's grammar is found by its transaction set
// (or CONTRL version), not by the message type `999`, `997` or `CONTRL` on the artifact.
import type { AcknowledgementSettings, MergePolicy } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { ACK_LEG, ackWorld, demoSet, x12File } from '../acks/support.ts';
import { ordersFile } from '../envelope/support.ts';
import { TENANT } from '../framework/support.ts';
import { BUYER, documentsOf, interchange, ordersMessage } from '../parse/support.ts';
import {
  deliveredFiles,
  engine,
  processAll,
  pumpAll,
  receiveRun,
  segments,
  waitFor,
} from './support.ts';

const PER_RUN: MergePolicy = { kind: 'per-run' };
const WINDOW: MergePolicy = { kind: 'window', windowSeconds: 60 };

/** A world whose sending partner asks for `ack` through ACK_LEG, which merges with `policy`. */
function mergingAckWorld(ack: AcknowledgementSettings, policy: MergePolicy) {
  return ackWorld(
    { ...ack, outboundLegId: ACK_LEG.id },
    { legs: [{ ...ACK_LEG, mergePolicy: policy }] },
  );
}

/** Two X12 files, each with one group; the acknowledgement of each answers group 11. */
const x12Files = [
  x12File([[demoSet('0001')]], '000000007'),
  x12File([[demoSet('0002')]], '000000008'),
];

/** The acknowledgement documents made from the received files, with their status. */
async function ackDocuments(world: Awaited<ReturnType<typeof ackWorld>>, ids: readonly string[]) {
  const documents = [];
  for (const id of ids) {
    documents.push(...(await documentsOf(world, id)).filter((d) => d.direction === 'out'));
  }
  return documents;
}

const tags = (text: string) => segments(text).map((s) => s[0]);

describe('WP-306b merged acknowledgements', () => {
  for (const kind of ['x12-999', 'x12-997'] as const) {
    const type = kind === 'x12-999' ? '999' : '997';

    it(`REQ-ENG-040 WP-306b AC1 a per-run batch of two ${type}s flushes into one interchange`, async () => {
      const world = await mergingAckWorld({ kind, when: 'always' }, PER_RUN);
      const { ids } = await receiveRun(world, x12Files);
      const { handlers, delivered, flushes } = engine(world.deps);
      expect(await processAll(world, ids)).toEqual([]);
      await pumpAll(world, handlers);

      // Both files may end the run's pending count, so the batch may get two flush messages.
      expect(new Set(flushes.map((j) => j.artifactId)).size).toBe(1);
      const files = await deliveredFiles(world, delivered);
      expect(files).toHaveLength(1);
      const [file] = files;
      expect(file?.artifact).toMatchObject({
        kind: 'file',
        direction: 'out',
        stage: 'enveloped',
        status: 'queued',
        editype: 'x12',
        messageType: type,
        toPartnerId: BUYER,
        controlRef: '000000001',
      });
      const text = file?.text ?? '';
      expect(tags(text).filter((t) => t === 'ISA')).toHaveLength(1);
      expect(tags(text).filter((t) => t === 'GS')).toHaveLength(1);
      expect(
        segments(text)
          .filter((s) => s[0] === 'ST')
          .map((s) => s[1]),
      ).toEqual([type, type]);
      expect(segments(text).find((s) => s[0] === 'GS')?.[1]).toBe('FA');
      expect(segments(text).find((s) => s[0] === 'GE')?.[1]).toBe('2');
      expect((await ackDocuments(world, ids)).map((d) => d.status)).toEqual(['ok', 'ok']);
    });
  }

  it('REQ-ENG-041 WP-306b AC2 a window batch of 999s from two runs flushes into one interchange', async () => {
    const world = await mergingAckWorld({ kind: 'x12-999', when: 'always' }, WINDOW);
    const { handlers, delivered, flushes } = engine(world.deps);
    const first = await receiveRun(world, [x12Files[0] as string]);
    expect(await processAll(world, first.ids)).toEqual([]);
    await pumpAll(world, handlers);
    const second = await receiveRun(world, [x12Files[1] as string]);
    expect(await processAll(world, second.ids)).toEqual([]);
    await pumpAll(world, handlers);
    expect(delivered).toEqual([]);

    await waitFor(world, handlers, 90);
    expect(flushes.length).toBeGreaterThan(0);
    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    const text = files[0]?.text ?? '';
    expect(files[0]?.artifact).toMatchObject({ stage: 'enveloped', messageType: '999' });
    expect(tags(text).filter((t) => t === 'ISA')).toHaveLength(1);
    expect(
      segments(text)
        .filter((s) => s[0] === 'ST')
        .map((s) => s[1]),
    ).toEqual(['999', '999']);
  });

  it('REQ-ENG-040 WP-306b AC1 a per-run batch of two CONTRLs flushes into one interchange', async () => {
    const world = await mergingAckWorld(
      { kind: 'edifact-contrl', level: 'interchange', when: 'always' },
      PER_RUN,
    );
    const files = [ordersFile(), interchange([ordersMessage('2')]).replace('+IC1', '+IC2')];
    const { ids } = await receiveRun(world, files);
    const { handlers, delivered, flushes } = engine(world.deps);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);

    expect(new Set(flushes.map((j) => j.artifactId)).size).toBe(1);
    const out = await deliveredFiles(world, delivered);
    expect(out).toHaveLength(1);
    const text = out[0]?.text ?? '';
    expect(out[0]?.artifact).toMatchObject({ editype: 'edifact', messageType: 'CONTRL' });
    const unh = text.split("'").filter((s) => s.startsWith('UNH+'));
    expect(unh).toHaveLength(2);
    for (const segment of unh) expect(segment).toMatch(/\+CONTRL:2:2:UN/);
    expect(text.split("'").filter((s) => s.startsWith('UNB+'))).toHaveLength(1);
    expect(text).toMatch(/UNZ\+2\+/);
    const tracking = world.adapters.tracking;
    const file = await tracking.getArtifact(TENANT, out[0]?.artifact.id ?? '');
    expect(file?.status).toBe('queued');
  });
});
