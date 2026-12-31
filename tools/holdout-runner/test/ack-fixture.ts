import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemClock } from '@spur/adapters-local';
import { type Database, DEMO_CODE_LISTS, insertValidated, withTenant } from '@spur/db';
import {
  channel,
  codeList,
  codeListEntry,
  envelopeProfile,
  grammar,
  partner,
  partnerIdentifier,
  route,
  routeInbound,
  routeOutbound,
} from '@spur/db/schema';
import { demoRouteInput } from '@spur/worker/local';
import { parse } from 'yaml';
import { createScenarioTenant } from '../src/local/target.ts';

// A tenant of its own with a passthrough route (WP-314g AC3 and AC6, WP-314o AC1): RETAILCO's
// CONTRL goes out on leg 2 (its acknowledgement leg, WP-522b), not on the reply leg 1; BIGBOX,
// which acknowledges our files, gets the passed-through ORDERS on leg 1. Its channels are
// `localdir`: `ack-in`, `ack-out` and `ack-contrl`.

// The invented CONTRL test grammar (Q-1095).
const CONTRL_22 = parse(
  readFileSync(
    new URL(
      '../../../packages/grammar-packs/test-grammars/edifact/CONTRL_22.yaml',
      import.meta.url,
    ),
    'utf8',
  ),
) as Record<string, unknown>;

/** Seeds the fixture tenant's rows and returns its id, admin key and folders root. */
export async function seedAckFixture(
  db: Database,
  options: { bigboxSlaMinutes?: number | null } = {},
): Promise<{ tenantId: string; key: string; root: string }> {
  const clock = new SystemClock();
  const { tenantId, key } = await createScenarioTenant(db, 'ack fixture', clock);
  const root = await mkdtemp(join(tmpdir(), 'spur-holdout-acks-'));
  const { orders } = (await demoRouteInput(root)).grammars;
  const rowId = () => randomUUID();
  const partners = { self: rowId(), retailco: rowId(), bigbox: rowId() };
  const channels = { in: rowId(), out: rowId(), contrl: rowId() };
  const routeId = rowId();
  const legs = { reply: rowId(), ack: rowId() };
  const checksum = (body: unknown) =>
    createHash('sha256').update(JSON.stringify(body)).digest('hex');
  await withTenant(db, tenantId, async (tx) => {
    for (const g of [orders, CONTRL_22 as unknown as typeof orders]) {
      await insertValidated(tx, grammar, {
        id: rowId(),
        tenantId,
        editype: String(g.editype),
        messageType: String(g.messageType),
        version: Number(g.version),
        status: 'published',
        extendsId: null,
        body: (g.body ?? g) as Record<string, unknown>,
        checksum: checksum(g.body ?? g),
      });
    }
    for (const [code, values] of Object.entries(DEMO_CODE_LISTS)) {
      const listId = rowId();
      await tx
        .insert(codeList)
        .values({ id: listId, tenantId, code, name: code, columns: [], updatedAt: clock.now() });
      await insertValidated(
        tx,
        codeListEntry,
        values.map((value) => ({ tenantId, listId, key: value, values: {} })),
      );
    }
    const partnerRows = [
      [partners.self, 'SELF', true, {}, '7000000000001'],
      [
        partners.retailco,
        'RETAILCO',
        false,
        {
          acknowledgement: {
            kind: 'edifact-contrl',
            level: 'interchange',
            when: 'always',
            outboundLegId: legs.ack,
          },
        },
        '7000000000002',
      ],
      [partners.bigbox, 'BIGBOX', false, { acknowledgesOurFiles: true }, '7000000000003'],
    ] as const;
    for (const [id, code, isSelf, attributes, gln] of partnerRows) {
      await insertValidated(tx, partner, {
        id,
        tenantId,
        code,
        name: code,
        isSelf,
        active: true,
        // BIGBOX's own deadline, if any (WP-314o AC1); the others fall back to the tenant's.
        ackSlaMinutes: code === 'BIGBOX' ? (options.bigboxSlaMinutes ?? null) : null,
        attributes,
      });
      await tx.insert(partnerIdentifier).values({
        id: rowId(),
        tenantId,
        partnerId: id,
        standard: 'edifact',
        qualifier: '14',
        value: gln,
      });
    }
    await insertValidated(tx, envelopeProfile, {
      id: rowId(),
      tenantId,
      partnerId: null,
      editype: 'edifact',
      settings: {
        editype: 'edifact',
        unaEmission: 'never',
        syntaxIdentifier: 'UNOC',
        syntaxVersion: '3',
        sender: { id: '7000000000001', qualifier: '14' },
        recipient: { id: '7000000000003', qualifier: '14' },
        testIndicator: false,
      },
    });
    // RETAILCO's own recipient id, so its CONTRL is an interchange to RETAILCO (REQ-ENV-005).
    await insertValidated(tx, envelopeProfile, {
      id: rowId(),
      tenantId,
      partnerId: partners.retailco,
      editype: 'edifact',
      settings: { editype: 'edifact', recipient: { id: '7000000000002', qualifier: '14' } },
    });
    const localdir = (id: string, code: string, direction: 'in' | 'out', folder: string) => ({
      id,
      tenantId,
      code,
      name: code,
      direction,
      type: 'localdir',
      settings: direction === 'in' ? { folder, postAction: 'delete' } : { folder },
      secretRef: null,
      scheduleCron: null,
      timezone: 'UTC',
      filenameTemplate: null,
      archive: false,
      active: true,
    });
    for (const c of [
      localdir(channels.in, 'ack-in', 'in', join(root, 'in')),
      localdir(channels.out, 'ack-out', 'out', join(root, 'out')),
      localdir(channels.contrl, 'ack-contrl', 'out', join(root, 'contrl')),
    ]) {
      await insertValidated(tx, channel, c);
    }
    await insertValidated(tx, route, {
      id: routeId,
      tenantId,
      code: 'ACK-PASS',
      name: 'Passthrough with an acknowledgement leg',
      mode: 'passthrough',
      active: true,
      settings: {},
    });
    await tx.insert(routeInbound).values({
      id: rowId(),
      tenantId,
      routeId,
      channelId: channels.in,
      editype: 'edifact',
      messageType: null,
      fixedFromPartnerId: null,
      fixedToPartnerId: null,
      unknownPartnerPolicy: 'error',
      seq: 1,
    });
    for (const [id, channelId, seq, messageType] of [
      [legs.reply, channels.out, 1, null],
      [legs.ack, channels.contrl, 2, 'CONTRL'],
    ] as const) {
      await insertValidated(tx, routeOutbound, {
        id,
        tenantId,
        routeId,
        channelId,
        editype: messageType === null ? null : 'edifact',
        messageType,
        toPartnerId: null,
        toGroupId: null,
        testIndicator: null,
        envelopeProfileId: null,
        mergePolicy: { kind: 'none' },
        seq,
      });
    }
  });
  return { tenantId, key, root };
}
