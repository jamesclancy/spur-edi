import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TestClock } from '@spur/adapters-local';
import type { TrackingChangeRecord } from '@spur/search';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalStackAdapters } from '../src/index.ts';

// The services are mocked: start contacts none of them, and the DynamoDB document client answers
// every command with an empty result.
vi.mock('../src/bootstrap.ts', async (original) => ({
  ...(await original<typeof import('../src/bootstrap.ts')>()),
  bootstrapTrackingTable: async () => false,
}));
vi.mock('../src/local-bootstrap.ts', async (original) => ({
  ...(await original<typeof import('../src/local-bootstrap.ts')>()),
  bootstrapBucket: async () => false,
  bootstrapQueues: async () => [],
}));
vi.mock('../src/search-opensearch.ts', async (original) => ({
  ...(await original<typeof import('../src/search-opensearch.ts')>()),
  bootstrapSearchIndex: async () => undefined,
}));

const TENANT = '0190a000-0000-7000-8000-000000000001';
const ARTIFACT = {
  id: '0190a000-0000-7000-8000-0000000000a1',
  kind: 'file',
  direction: 'in',
  stage: 'received',
  runId: '0190a000-0000-7000-8000-0000000000b1',
  // Uncounted, so the create is one plain put, the write that can ask for the old image.
  counted: false,
} as const;

function recordDynamoCommands(): unknown[] {
  const inputs: unknown[] = [];
  vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation((async (command: {
    input: unknown;
  }) => {
    inputs.push(command.input);
    return {};
  }) as unknown as DynamoDBDocumentClient['send']);
  return inputs;
}

const asksOldImages = (input: unknown) =>
  JSON.stringify(input).includes('"ReturnValues":"ALL_OLD"');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Q-280 createLocalStackAdapters onTrackingChange (mocked clients)', () => {
  it('Q-280 AC2 REQ-ARC-002 without the hook the tracking store asks for no old images', async () => {
    const inputs = recordDynamoCommands();
    const set = await createLocalStackAdapters({});
    try {
      await set.tracking.createArtifact(TENANT, ARTIFACT);
      expect(inputs.length).toBeGreaterThan(0);
      expect(inputs.filter(asksOldImages)).toEqual([]);
    } finally {
      await set.close();
    }
  });

  it('Q-280 AC2 REQ-ARC-002 with the hook the set passes it to its own tracking store', async () => {
    const inputs = recordDynamoCommands();
    const seen: TrackingChangeRecord[][] = [];
    const set = await createLocalStackAdapters(
      {},
      { onTrackingChange: (records) => void seen.push(records) },
    );
    try {
      // Building the set makes no tracking change.
      expect(seen).toEqual([]);
      await set.tracking.createArtifact(TENANT, ARTIFACT);
      expect(inputs.some(asksOldImages)).toBe(true);
      expect(seen.flat().some((r) => r.newImage?.id === ARTIFACT.id)).toBe(true);
    } finally {
      await set.close();
    }
  });

  it('REQ-CON-006 CR-037 a clock passed in is the set clock and stamps tracking writes', async () => {
    const inputs = recordDynamoCommands();
    const clock = new TestClock('2026-06-01T10:00:00.000Z');
    const set = await createLocalStackAdapters({}, { clock });
    try {
      expect(set.clock).toBe(clock);
      await set.tracking.createArtifact(TENANT, ARTIFACT);
      expect(JSON.stringify(inputs)).toContain('2026-06-01T10:00:00.000Z');
    } finally {
      await set.close();
    }
  });
});
