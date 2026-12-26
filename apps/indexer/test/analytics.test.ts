import type { Artifact } from '@spur/ports';
import {
  DEFAULT_RETENTION,
  encodeArtifact,
  encodeEvent,
  encodeRun,
  type Item,
} from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { type AnalyticsChange, toAnalyticsRow } from '../src/analytics.ts';
import { linkItem, TENANT_A, TENANT_B } from './support.ts';

const ID = '0190a000-0000-7000-8000-0000000000a1';
const RUN = '0190a000-0000-7000-8000-0000000000b1';
const PARENT = '0190a000-0000-7000-8000-0000000000c1';
/** Stands for payload text, tree content and secret values; it must reach no row. */
const SENTINEL = 'PAYLOAD-SENTINEL';

const artifact: Artifact = {
  tenantId: TENANT_A,
  id: ID,
  kind: 'document',
  direction: 'in',
  stage: 'translated',
  status: 'error',
  editype: 'x12',
  messageType: '850',
  fromPartnerId: 'ACME',
  toPartnerId: 'SELF',
  businessRef: 'PO-1001',
  controlRef: '000000123',
  test: false,
  filename: `${SENTINEL}.edi`,
  blob: { key: `t/${TENANT_A}/proc/${SENTINEL}`, offset: 0, length: 10 },
  tree: { key: `t/${TENANT_A}/tree/${SENTINEL}` },
  runId: RUN,
  routeId: 'route-1',
  channelId: 'channel-1',
  parentIds: [PARENT],
  mappingVersionId: 'mv-1',
  attempt: 1,
  error: { code: 'MAPPING_FAILED', message: `bad ${SENTINEL}`, details: { line: SENTINEL } },
  ackState: 'none',
  version: 4,
  createdAt: '2026-12-01T23:59:58.000Z',
  updatedAt: '2026-12-02T00:00:01.500Z',
};

const change = (
  item: Item,
  eventName: AnalyticsChange['eventName'] = 'MODIFY',
  extra: Partial<AnalyticsChange> = {},
): AnalyticsChange => ({
  eventName,
  keys: { PK: item.PK as string, SK: item.SK as string },
  ...(eventName === 'REMOVE' ? { oldImage: item } : { newImage: item }),
  ...extra,
});

const artifactItem = (a: Artifact = artifact) => encodeArtifact(a, DEFAULT_RETENTION);
const eventItem = (data?: Record<string, unknown>) =>
  encodeEvent(
    TENANT_A,
    {
      artifactId: ID,
      at: '2026-12-02T10:00:00.000Z',
      seq: 3,
      level: 'error',
      code: 'MAPPING_FAILED',
      message: 'Mapping failed',
      ...(data === undefined ? {} : { data }),
    },
    DEFAULT_RETENTION,
  );

describe('WP-609 AC1 analytics record mapping', () => {
  it('section 7 REQ-SEC-003 an artifact item maps to an artifacts row with tenant_id, day and the listed fields', () => {
    expect(toAnalyticsRow(change(artifactItem()))).toEqual({
      destination_table: 'artifacts',
      tenant_id: TENANT_A,
      day: '2026-12-02',
      changed_at: '2026-12-02T00:00:01.500Z',
      change: 'MODIFY',
      artifact_id: ID,
      kind: 'document',
      direction: 'in',
      stage: 'translated',
      status: 'error',
      editype: 'x12',
      message_type: '850',
      from_partner_id: 'ACME',
      to_partner_id: 'SELF',
      business_ref: 'PO-1001',
      control_ref: '000000123',
      test: false,
      run_id: RUN,
      route_id: 'route-1',
      channel_id: 'channel-1',
      parent_ids: JSON.stringify([PARENT]),
      mapping_version_id: 'mv-1',
      attempt: 1,
      error_code: 'MAPPING_FAILED',
      ack_state: 'none',
      ack_due_at: null,
      version: 4,
      created_at: '2026-12-01T23:59:58.000Z',
      updated_at: '2026-12-02T00:00:01.500Z',
    });
  });

  it('section 7 an artifact removed (TTL) maps from the old image on the day of the removal', () => {
    const row = toAnalyticsRow(
      change(artifactItem(), 'REMOVE', { approximateCreationDateTime: 1_799_020_800 }),
    );
    expect(row).toMatchObject({
      destination_table: 'artifacts',
      change: 'REMOVE',
      changed_at: '2027-01-04T00:00:00.000Z',
      day: '2027-01-04',
    });
  });

  it('section 7 an event item maps to an artifact_events row', () => {
    expect(toAnalyticsRow(change(eventItem({ count: 2, actor: 'user-1' }), 'INSERT'))).toEqual({
      destination_table: 'artifact_events',
      tenant_id: TENANT_A,
      day: '2026-12-02',
      changed_at: '2026-12-02T10:00:00.000Z',
      artifact_id: ID,
      seq: 3,
      level: 'error',
      code: 'MAPPING_FAILED',
      message: 'Mapping failed',
      data: JSON.stringify({ count: 2, actor: 'user-1' }),
    });
  });

  it('section 7 other item kinds and event removals produce no row', () => {
    const run = encodeRun(
      {
        tenantId: TENANT_A,
        id: RUN,
        trigger: 'manual',
        status: 'running',
        open: false,
        startedAt: '2026-12-02T00:00:00.000Z',
      } as Parameters<typeof encodeRun>[0],
      DEFAULT_RETENTION,
    );
    for (const c of [
      change(linkItem(TENANT_A, PARENT, ID)),
      change(run),
      change(eventItem(), 'REMOVE'),
      { eventName: 'MODIFY', keys: { PK: 'not-a-key', SK: 'META' } } as AnalyticsChange,
    ]) {
      expect(toAnalyticsRow(c)).toBeUndefined();
    }
  });

  it('REQ-SEC-003 REQ-CON-008 no row carries payload bytes, trees, error text or secret values', () => {
    const rows = [
      toAnalyticsRow(change(artifactItem())),
      toAnalyticsRow(change(eventItem({ notes: [SENTINEL] }), 'INSERT')),
      toAnalyticsRow(change(eventItem({ nested: { value: SENTINEL } }), 'INSERT')),
      toAnalyticsRow(change(eventItem({ password: 'x', count: 1 }), 'INSERT')),
      toAnalyticsRow(change(eventItem({ text: `${SENTINEL}${'x'.repeat(300)}` }), 'INSERT')),
    ];
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toContain(SENTINEL);
      expect(JSON.stringify(row)).not.toMatch(/blob|tree|filename|password/);
    }
    expect(rows.slice(1).map((r) => (r as { data: unknown }).data)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it('REQ-TRK-001 an image whose tenant or id does not match its key is refused', () => {
    const item = artifactItem();
    const other = artifactItem({ ...artifact, tenantId: TENANT_B });
    expect(() =>
      toAnalyticsRow({
        eventName: 'MODIFY',
        keys: { PK: item.PK as string, SK: 'META' },
        newImage: other,
      }),
    ).toThrow();
    expect(() =>
      toAnalyticsRow({ eventName: 'MODIFY', keys: { PK: item.PK as string, SK: 'META' } }),
    ).toThrow();
  });
});
