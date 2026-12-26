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
type EventInput = Omit<Parameters<typeof encodeEvent>[1], 'artifactId' | 'at' | 'seq'>;
const eventItem = (event: EventInput) =>
  encodeEvent(
    TENANT_A,
    { artifactId: ID, at: '2026-12-02T10:00:00.000Z', seq: 3, ...event },
    DEFAULT_RETENTION,
  );

// Events as the engine, the API and the AS2 channel write them (engine deliver/stage.ts,
// commit.ts, acks/match.ts, envelope/merge.ts, api monitoring.ts, channels as2/mdn.ts).
const REMOTE_NAME = `ACME_PO_${SENTINEL}_${'x'.repeat(160)}.edi`;
const fileSent: EventInput = {
  level: 'info',
  code: 'SENT',
  message: 'The file was sent',
  data: {
    remoteName: REMOTE_NAME,
    bytes: 1200,
    channelId: 'channel-1',
    startedAt: '2026-12-02T09:59:58.000Z',
    completedAt: '2026-12-02T10:00:00.000Z',
  },
};
const deliverRetry: EventInput = {
  level: 'warn',
  code: 'CHANNEL_UNREACHABLE',
  message: `connect ECONNREFUSED for ${SENTINEL}`,
  data: {
    failures: 1,
    filename: `${SENTINEL}.edi`,
    retryAt: '2026-12-02T10:05:00.000Z',
    uploadStarted: false,
  },
};
/** A stage error: commit.ts copies the error message, here a script's ctx.fail() text. */
const mappingFailed: EventInput = {
  level: 'error',
  code: 'MAPPING_FAILED',
  message: `Customer ${SENTINEL}, 1 Main St: card 4111111111111111 invalid`,
};
const discarded: EventInput = {
  level: 'info',
  code: 'DISCARDED',
  message: 'Discarded by an operator',
  data: { reason: `duplicate from ${SENTINEL}`, actor: 'user-1', from: 'error' },
};
const ackUnmatched: EventInput = {
  level: 'warn',
  code: 'ACK_UNMATCHED',
  message: 'No sent file has the reference',
  data: { messageType: '997', reference: '000000123', partnerId: 'ACME' },
};
const mergeOpened: EventInput = {
  level: 'info',
  code: 'MERGE_BATCH',
  message: 'Merge batch opened',
  data: {
    mergeKey: `k-${SENTINEL}`,
    batchId: 'b-1',
    legId: 'leg-1',
    policy: 'window',
    windowSeconds: 300,
  },
};
const as2Mdn: EventInput = {
  level: 'info',
  code: 'AS2_MDN',
  message: 'The partner returned a positive MDN',
  data: { mdnStatus: 'positive', transferId: 't-1', disposition: 'processed' },
};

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

  it('section 7 an event item maps to an artifact_events row with only allow-listed data', () => {
    expect(toAnalyticsRow(change(eventItem(fileSent), 'INSERT'))).toEqual({
      destination_table: 'artifact_events',
      tenant_id: TENANT_A,
      day: '2026-12-02',
      changed_at: '2026-12-02T10:00:00.000Z',
      artifact_id: ID,
      seq: 3,
      level: 'info',
      code: 'SENT',
      message: 'The file was sent',
      data: JSON.stringify({
        bytes: 1200,
        channelId: 'channel-1',
        startedAt: '2026-12-02T09:59:58.000Z',
        completedAt: '2026-12-02T10:00:00.000Z',
      }),
    });
    const data = (e: EventInput) =>
      (toAnalyticsRow(change(eventItem(e), 'INSERT')) as { data: string | null }).data;
    expect(data(ackUnmatched)).toBe(
      JSON.stringify({ messageType: '997', reference: '000000123', partnerId: 'ACME' }),
    );
    expect(data(mergeOpened)).toBe(
      JSON.stringify({ batchId: 'b-1', legId: 'leg-1', policy: 'window', windowSeconds: 300 }),
    );
    expect(data(as2Mdn)).toBe(
      JSON.stringify({ mdnStatus: 'positive', transferId: 't-1', disposition: 'processed' }),
    );
    expect(data(discarded)).toBe(JSON.stringify({ actor: 'user-1', from: 'error' }));
  });

  it('SPEC-Q-850 REQ-SEC-003 warn and error events keep level and code but no message', () => {
    for (const e of [deliverRetry, mappingFailed, ackUnmatched]) {
      const row = toAnalyticsRow(change(eventItem(e), 'INSERT'));
      expect(row).toMatchObject({ level: e.level, code: e.code, message: null });
    }
  });

  it('SPEC-Q-850 REQ-SEC-003 an info event keeps its message only when its code has fixed engine text', () => {
    const message = (e: EventInput) =>
      (toAnalyticsRow(change(eventItem(e), 'INSERT')) as { message: string | null }).message;
    // commit.ts and parse/restart.ts: a script's ctx.skip(reason), up to 1,000 characters.
    const skipped: EventInput = {
      level: 'info',
      code: 'SKIPPED',
      message: `Customer ${SENTINEL}, 1 Main St: card 4111111111111111`,
    };
    // acks/match.ts: the text names the partner document's message type.
    const ackMatched: EventInput = {
      level: 'info',
      code: 'ACK_MATCHED',
      message: `The partner's ${SENTINEL} gave the file the result accepted`,
    };
    const unknown: EventInput = { level: 'info', code: 'SOMETHING_NEW', message: SENTINEL };
    const noCode: EventInput = { level: 'info', message: SENTINEL };
    for (const e of [skipped, ackMatched, unknown, noCode]) expect(message(e)).toBeNull();
    expect(message(fileSent)).toBe('The file was sent');
    expect(message(discarded)).toBe('Discarded by an operator');
    expect(message(mergeOpened)).toBe('Merge batch opened');
    expect(message(as2Mdn)).toBe('The partner returned a positive MDN');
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
      change(eventItem(fileSent), 'REMOVE'),
      { eventName: 'MODIFY', keys: { PK: 'not-a-key', SK: 'META' } } as AnalyticsChange,
    ]) {
      expect(toAnalyticsRow(c)).toBeUndefined();
    }
  });

  it('REQ-SEC-003 REQ-CON-008 no row carries payload bytes, trees, file names, error or script text, or secret values', () => {
    const probe: EventInput = {
      level: 'info',
      code: 'SENT',
      message: 'The file was sent',
      data: {
        apiKey: SENTINEL,
        passphrase: SENTINEL,
        sessionCookie: SENTINEL,
        remoteName: SENTINEL.padEnd(200, 'x'),
        notes: [SENTINEL],
        nested: { value: SENTINEL },
      },
    };
    const rows = [
      toAnalyticsRow(change(artifactItem())),
      ...[fileSent, deliverRetry, mappingFailed, discarded, mergeOpened, probe].map((e) =>
        toAnalyticsRow(change(eventItem(e), 'INSERT')),
      ),
    ];
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toContain(SENTINEL);
      expect(JSON.stringify(row)).not.toMatch(
        /blob|tree|filename|remoteName|reason|apiKey|passphrase|Cookie|4111/,
      );
    }
    expect((rows.at(-1) as { data: unknown }).data).toBeNull();
    // A value of an allowed key that is long or not a scalar is dropped too.
    const long = toAnalyticsRow(
      change(
        eventItem({ ...ackUnmatched, data: { reference: 'r'.repeat(201), partnerId: ['x'] } }),
        'INSERT',
      ),
    );
    expect((long as { data: unknown }).data).toBeNull();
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
