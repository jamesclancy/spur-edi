import type { Artifact } from '@spur/ports';
import { makeIndexDoc } from '@spur/ports/contract';
import { DEFAULT_RETENTION, encodeArtifact, type Item, keys } from '@spur/tracking';

export const TENANT_A = '0190a000-0000-7000-8000-00000000000a';
export const TENANT_B = '0190a000-0000-7000-8000-00000000000b';
export const WINDOW = { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' };

type Wire = Record<string, unknown>;

/** DynamoDB JSON for a plain value, as a Streams record carries it. */
export function wire(value: unknown): Wire {
  if (value === null) return { NULL: true };
  if (typeof value === 'string') return { S: value };
  if (typeof value === 'boolean') return { BOOL: value };
  if (typeof value === 'number' || typeof value === 'bigint') return { N: String(value) };
  if (Array.isArray(value)) return { L: value.map(wire) };
  return { M: wireItem(value as Item) };
}
export function wireItem(item: object): Record<string, Wire> {
  return Object.fromEntries(Object.entries(item).map(([k, v]) => [k, wire(v)]));
}

export function artifactItem(tenantId: string, overrides: Partial<Artifact> = {}): Item {
  const artifact = { ...makeIndexDoc(tenantId), ...overrides } as Artifact;
  return encodeArtifact(artifact, DEFAULT_RETENTION);
}

export function streamRecord(
  sequenceNumber: string,
  item: Item,
  eventName: 'INSERT' | 'MODIFY' | 'REMOVE' = 'MODIFY',
) {
  const images =
    eventName === 'REMOVE' ? { OldImage: wireItem(item) } : { NewImage: wireItem(item) };
  return {
    eventID: `event-${sequenceNumber}`,
    eventName,
    eventSource: 'aws:dynamodb',
    dynamodb: {
      ApproximateCreationDateTime: 1_794_736_800,
      Keys: wireItem({ PK: item.PK, SK: item.SK }),
      SequenceNumber: sequenceNumber,
      StreamViewType: 'NEW_AND_OLD_IMAGES',
      ...images,
    },
  };
}

export function linkItem(tenantId: string, parentId: string, childId: string): Item {
  return { ...keys.childLink(tenantId, parentId, childId), type: 'childLink' };
}
