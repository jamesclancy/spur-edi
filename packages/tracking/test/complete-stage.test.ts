import type { Status } from '@spur/domain';
import { expect, it } from 'vitest';
import type { Item, ItemTable, TransactOp } from '../src/index.ts';
import { createTrackingStore } from '../src/index.ts';

const T = '01900000-0000-7000-8000-000000000001';
const ID = '01900000-0000-7000-8000-00000000000a';

/** One item and no conditions: enough for createArtifact and completeStage. */
function oneItemStore() {
  let item: Item | null = null;
  const table = {
    get: async () => item,
    // The artifact and its run count are written together; only the artifact is kept.
    transact: async (ops: TransactOp[]) => {
      for (const op of ops) if ('put' in op) item = op.put;
    },
  } as Partial<ItemTable> as ItemTable;
  return createTrackingStore({ table, clock: { now: () => new Date('2026-12-23T10:00:00Z') } });
}

async function complete(from: Status) {
  const store = oneItemStore();
  const { version } = await store.createArtifact(T, {
    id: ID,
    kind: 'document',
    direction: 'in',
    stage: 'parsed',
    runId: T,
    status: from,
  });
  await store.completeStage(T, ID, { status: 'discarded', expectVersion: version });
  return store.getArtifact(T, ID);
}

it('REQ-ENG-001 Q-023 AC3 completeStage moves an artifact from processing to discarded', async () => {
  expect(await complete('processing')).toMatchObject({ status: 'discarded', version: 2 });
});

it('REQ-ENG-001 Q-023 completeStage does not discard a finished artifact', async () => {
  await expect(complete('ok')).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
});
