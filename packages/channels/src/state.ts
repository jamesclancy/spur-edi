import { createHash } from 'node:crypto';
import { isSpurError, SpurError } from '@spur/domain';
import type { Clock, StateEntry, TrackingStore } from '@spur/ports';
import { z } from 'zod';

// Q-049 (answered): the poller lease, "leave and remember", the previous listing and poll
// health live in TrackingStore state entries in a reserved namespace per channel,
// `sys.channel.<channelId>`, so no frozen contract changes. Keys:
//   lease            { holder, expiresAt }               TTL = lease length
//   listing          { files: { <hash>: [size, mtime] } } previous poll's unsettled files
//   health           { consecutiveFailures, lastSuccessAt, lastFailureAt, lastErrorCode }
//   seen.<hash>      { size, modifiedAt }                 a file left on the remote
//   value.<name>     { value }                            an adapter's own value (WP-707)
// Remote ids are hashed (SHA-256, hex) before use in a key, because keys.ts rejects `#` (Q-025).

export const CHANNEL_STATE_NAMESPACE_PREFIX = 'sys.channel.';

/** Most files kept in the stored listing, so the entry stays under the 64 KB state limit. */
export const MAX_LISTING_ENTRIES = 500;

const CONFLICT_RETRIES = 5;

export interface ChannelHealth {
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastErrorCode: string | null;
}

export interface ListedFile {
  remoteId: string;
  size?: number | undefined;
  modifiedAt?: Date | undefined;
}

export interface ListingEntry {
  size: number | null;
  modifiedAt: number | null;
}

/** Channel runtime state of one tenant (Q-049). */
export interface ChannelStateStore {
  /** True when this holder now holds the lease; false when another holder's lease is live. */
  takeLease(channelId: string, holder: string, seconds: number): Promise<boolean>;
  /** Extends a lease this holder holds; false when it lost the lease. */
  renewLease(channelId: string, holder: string, seconds: number): Promise<boolean>;
  /** Releases the lease if this holder holds it. */
  releaseLease(channelId: string, holder: string): Promise<void>;
  remember(channelId: string, remoteId: string, size?: number, modifiedAt?: Date): Promise<void>;
  /** True when the file was remembered with the same size and modified time. */
  isRemembered(
    channelId: string,
    remoteId: string,
    size?: number,
    modifiedAt?: Date,
  ): Promise<boolean>;
  /** The previous poll's listing, by remote id hash. */
  getLastListing(channelId: string): Promise<Map<string, ListingEntry>>;
  putLastListing(channelId: string, files: readonly ListedFile[]): Promise<void>;
  recordPollSuccess(channelId: string): Promise<ChannelHealth>;
  recordPollFailure(channelId: string, errorCode: string): Promise<ChannelHealth>;
  getHealth(channelId: string): Promise<ChannelHealth>;
  /** An adapter's value kept between polls, such as the `database` watermark; undefined if none. */
  getValue(channelId: string, name: string): Promise<unknown>;
  putValue(channelId: string, name: string, value: unknown): Promise<void>;
}

const VALUE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const valueKey = (name: string): string => {
  if (!VALUE_NAME.test(name)) throw new SpurError('INTERNAL', 'Invalid channel state value name');
  return `value.${name}`;
};

/** Lower-case hex SHA-256 of a remote id, for use in state keys (Q-025). */
export function remoteIdHash(remoteId: string): string {
  return createHash('sha256').update(remoteId, 'utf8').digest('hex');
}

const leaseSchema = z.object({ holder: z.string(), expiresAt: z.iso.datetime() });
const seenSchema = z.object({ size: z.number().nullable(), modifiedAt: z.number().nullable() });
const listingSchema = z.object({
  files: z.record(z.string(), z.tuple([z.number().nullable(), z.number().nullable()])),
});
const healthSchema = z.object({
  consecutiveFailures: z.number().int().nonnegative(),
  lastSuccessAt: z.string().nullable(),
  lastFailureAt: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
});

const valueSchema = z.object({ value: z.unknown() });

const EMPTY_HEALTH: ChannelHealth = {
  consecutiveFailures: 0,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastErrorCode: null,
};

const isConflict = (error: unknown): boolean => isSpurError(error) && error.code === 'CONFLICT';

function decode<T>(schema: z.ZodType<T>, entry: StateEntry | null): T | undefined {
  if (entry === null) return undefined;
  const parsed = schema.safeParse(entry.value);
  if (!parsed.success) {
    throw new SpurError('INTERNAL', 'Channel state entry is malformed', {
      details: { namespace: entry.namespace, key: entry.key },
    });
  }
  return parsed.data;
}

function leaseSeconds(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds <= 0) {
    throw new SpurError('INTERNAL', 'Lease length must be a positive whole number of seconds');
  }
  return seconds;
}

/** ChannelStateStore over TrackingStore state entries; use the memory store in tests. */
export function createChannelStateStore(
  tracking: TrackingStore,
  clock: Clock,
  tenantId: string,
): ChannelStateStore {
  const ns = (channelId: string): string => `${CHANNEL_STATE_NAMESPACE_PREFIX}${channelId}`;
  const get = (channelId: string, key: string) => tracking.getState(tenantId, ns(channelId), key);
  const put = (
    channelId: string,
    key: string,
    value: unknown,
    expectVersion: number | null,
    ttlSeconds?: number,
  ) =>
    tracking.putState(
      tenantId,
      { namespace: ns(channelId), key, value, ...(ttlSeconds === undefined ? {} : { ttlSeconds }) },
      expectVersion,
    );

  /** Read-modify-write with the entry version; retried on CONFLICT. */
  async function update<T>(
    channelId: string,
    key: string,
    schema: z.ZodType<T>,
    change: (current: T | undefined) => T,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const entry = await get(channelId, key);
      const next = change(decode(schema, entry));
      try {
        await put(channelId, key, next, entry?.version ?? null);
        return next;
      } catch (error) {
        if (!isConflict(error) || attempt >= CONFLICT_RETRIES) throw error;
      }
    }
  }

  async function writeLease(
    channelId: string,
    holder: string,
    seconds: number,
    mustHold: boolean,
  ): Promise<boolean> {
    const length = leaseSeconds(seconds);
    const entry = await get(channelId, 'lease');
    const lease = decode(leaseSchema, entry);
    const now = clock.now().getTime();
    const live = lease !== undefined && Date.parse(lease.expiresAt) > now;
    if (live && lease.holder !== holder) return false;
    if (mustHold && (!live || lease?.holder !== holder)) return false;
    const expiresAt = new Date(now + length * 1000).toISOString();
    try {
      await put(channelId, 'lease', { holder, expiresAt }, entry?.version ?? null, length);
      return true;
    } catch (error) {
      if (isConflict(error)) return false;
      throw error;
    }
  }

  return {
    takeLease: (channelId, holder, seconds) => writeLease(channelId, holder, seconds, false),
    renewLease: (channelId, holder, seconds) => writeLease(channelId, holder, seconds, true),
    async releaseLease(channelId, holder) {
      const entry = await get(channelId, 'lease');
      const lease = decode(leaseSchema, entry);
      if (entry === null || lease?.holder !== holder) return;
      try {
        await tracking.deleteState(tenantId, ns(channelId), 'lease', entry.version);
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    },

    async remember(channelId, remoteId, size, modifiedAt) {
      const key = `seen.${remoteIdHash(remoteId)}`;
      const value = { size: size ?? null, modifiedAt: modifiedAt?.getTime() ?? null };
      await update(channelId, key, seenSchema, () => value);
    },
    async isRemembered(channelId, remoteId, size, modifiedAt) {
      const seen = decode(seenSchema, await get(channelId, `seen.${remoteIdHash(remoteId)}`));
      return (
        seen !== undefined &&
        seen.size === (size ?? null) &&
        seen.modifiedAt === (modifiedAt?.getTime() ?? null)
      );
    },

    async getLastListing(channelId) {
      const listing = decode(listingSchema, await get(channelId, 'listing'));
      const map = new Map<string, ListingEntry>();
      for (const [hash, [size, modifiedAt]] of Object.entries(listing?.files ?? {})) {
        map.set(hash, { size, modifiedAt });
      }
      return map;
    },
    async putLastListing(channelId, files) {
      const entries: Record<string, [number | null, number | null]> = {};
      for (const file of files.slice(0, MAX_LISTING_ENTRIES)) {
        entries[remoteIdHash(file.remoteId)] = [
          file.size ?? null,
          file.modifiedAt?.getTime() ?? null,
        ];
      }
      await update(channelId, 'listing', listingSchema, () => ({ files: entries }));
    },

    recordPollSuccess: (channelId) =>
      update(channelId, 'health', healthSchema, (current) => ({
        ...(current ?? EMPTY_HEALTH),
        consecutiveFailures: 0,
        lastSuccessAt: clock.now().toISOString(),
      })),
    recordPollFailure: (channelId, errorCode) =>
      update(channelId, 'health', healthSchema, (current) => ({
        ...(current ?? EMPTY_HEALTH),
        consecutiveFailures: (current?.consecutiveFailures ?? 0) + 1,
        lastFailureAt: clock.now().toISOString(),
        lastErrorCode: errorCode,
      })),
    async getHealth(channelId) {
      return decode(healthSchema, await get(channelId, 'health')) ?? { ...EMPTY_HEALTH };
    },
    async getValue(channelId, name) {
      return decode(valueSchema, await get(channelId, valueKey(name)))?.value;
    },
    async putValue(channelId, name, value) {
      await update(channelId, valueKey(name), valueSchema, () => ({ value }));
    },
  };
}
