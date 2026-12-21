import type { Artifact } from '@spur/ports';

/** A tracking artifact item with every field set, payload references and lease included. */
export function fullArtifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    tenantId: '0190a000-0000-7000-8000-00000000000a',
    id: '0190a000-0000-7000-8000-0000000000d1',
    kind: 'document',
    direction: 'out',
    stage: 'translated',
    status: 'error',
    editype: 'x12',
    messageType: '850',
    fromPartnerId: 'partner-1',
    toPartnerId: 'partner-2',
    businessRef: 'PO-1001',
    controlRef: '000000042',
    test: false,
    filename: 'ACME_850.x12',
    blob: { key: 't/x/in/2026/11/15/f', offset: 10, length: 20 },
    tree: { key: 't/x/tree/d1' },
    runId: '0190a000-0000-7000-8000-0000000000f1',
    routeId: 'route-1',
    channelId: 'channel-1',
    parentIds: ['0190a000-0000-7000-8000-0000000000c1'],
    mappingVersionId: 'mv-1',
    attempt: 2,
    leaseUntil: '2026-11-15T10:05:00.000Z',
    error: { code: 'MAPPING_FAILED', message: 'no price', tenantCode: 'P01', details: { line: 3 } },
    ackState: 'expected',
    ackDueAt: '2026-11-16T10:00:00.000Z',
    version: 7,
    createdAt: '2026-11-15T10:00:00.000Z',
    updatedAt: '2026-11-15T10:01:00.000Z',
    ...overrides,
  };
}
