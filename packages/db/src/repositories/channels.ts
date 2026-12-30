import { type ChannelSettingsRegistry, idSchema } from '@spur/domain';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { channel } from '../../schema/index.ts';
import { insertValidated, updateValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';

// Channels (WP-502, REQ-CH-004). Every call runs in a `withTenant` transaction, so row-level
// security keeps it to the caller's tenant (REQ-SEC-001). Only the secret's reference is stored.

/** `archivedAt` (CR-087) is null or absent when the channel is not archived. */
export type ChannelRow = Omit<typeof channel.$inferSelect, 'tenantId' | 'archivedAt'> & {
  archivedAt?: Date | null;
};
/** The columns `upsertChannel` writes; the secret reference has its own write. */
export type ChannelFields = Omit<ChannelRow, 'id' | 'secretRef' | 'archivedAt'>;
/** Checks settings against the channel type's schema (REQ-DB-004). */
export type ChannelSettingsParser = Pick<ChannelSettingsRegistry, 'parse'>;

export interface ChannelsRepository {
  /** Channels by code, of one direction when given. */
  list(tx: TenantTx, direction: string | null): Promise<ChannelRow[]>;
  /** Rows by id; ids that are not UUIDs match nothing. */
  getMany(tx: TenantTx, ids: readonly string[]): Promise<ChannelRow[]>;
  codeTaken(tx: TenantTx, code: string, exceptId: string | null): Promise<boolean>;
  insert(
    tx: TenantTx,
    tenantId: string,
    id: string,
    fields: ChannelFields,
    channelSettings: ChannelSettingsParser,
  ): Promise<void>;
  update(
    tx: TenantTx,
    id: string,
    fields: ChannelFields,
    channelSettings: ChannelSettingsParser,
  ): Promise<void>;
  setSecretRef(tx: TenantTx, id: string, secretRef: string): Promise<void>;
}

const toRow = ({ tenantId: _, ...row }: typeof channel.$inferSelect): ChannelRow => row;

export function createChannelsRepository(): ChannelsRepository {
  return {
    async list(tx, direction) {
      const rows = await tx
        .select()
        .from(channel)
        .where(direction === null ? undefined : eq(channel.direction, direction))
        .orderBy(asc(sql`${channel.code} collate "C"`), asc(channel.id));
      return rows.map(toRow);
    },
    async getMany(tx, ids) {
      const valid = ids.filter((id) => idSchema.safeParse(id).success);
      if (valid.length === 0) return [];
      return (await tx.select().from(channel).where(inArray(channel.id, valid))).map(toRow);
    },
    async codeTaken(tx, code, exceptId) {
      const found = await tx
        .select({ id: channel.id })
        .from(channel)
        .where(
          and(
            eq(channel.code, code),
            exceptId === null ? undefined : ne(channel.id, exceptId),
            isNull(channel.archivedAt), // CR-087: an archived item's code is free
          ),
        )
        .limit(1);
      return found.length > 0;
    },
    async insert(tx, tenantId, id, fields, channelSettings) {
      await insertValidated(tx, channel, { ...fields, id, tenantId }, { channelSettings });
    },
    async update(tx, id, fields, channelSettings) {
      await updateValidated(tx, channel, fields, eq(channel.id, id), { channelSettings });
    },
    async setSecretRef(tx, id, secretRef) {
      await tx.update(channel).set({ secretRef }).where(eq(channel.id, id));
    },
  };
}
