import { createMemoryTrackingStore, TestClock } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import type { TrackingStore } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_STATE_NAMESPACE_PREFIX,
  createChannelStateStore,
  MAX_LISTING_ENTRIES,
  remoteIdHash,
} from '../src/state.ts';
import { CHANNEL_ID, TENANT } from './helpers.ts';

function make() {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const tracking = createMemoryTrackingStore({ clock });
  return { clock, tracking, state: createChannelStateStore(tracking, clock, TENANT) };
}

describe('ChannelStateStore (Q-049)', () => {
  it('REQ-CH-007 lease: take, refuse another holder, renew, release, expire', async () => {
    const { clock, state } = make();
    expect(await state.takeLease(CHANNEL_ID, 'a', 30)).toBe(true);
    expect(await state.takeLease(CHANNEL_ID, 'b', 30)).toBe(false);
    expect(await state.renewLease(CHANNEL_ID, 'b', 30)).toBe(false);
    expect(await state.renewLease(CHANNEL_ID, 'a', 30)).toBe(true);
    await state.releaseLease(CHANNEL_ID, 'b');
    expect(await state.takeLease(CHANNEL_ID, 'b', 30)).toBe(false);
    await state.releaseLease(CHANNEL_ID, 'a');
    expect(await state.takeLease(CHANNEL_ID, 'b', 30)).toBe(true);
    clock.advanceSeconds(31);
    expect(await state.renewLease(CHANNEL_ID, 'b', 30)).toBe(false);
    expect(await state.takeLease(CHANNEL_ID, 'a', 30)).toBe(true);
    await expect(state.takeLease(CHANNEL_ID, 'a', 0)).rejects.toThrow(SpurError);
  });

  it('REQ-CH-007 a lease write that loses a race returns false', async () => {
    const { clock, tracking } = make();
    const racing: TrackingStore = {
      ...tracking,
      getState: (...args) => tracking.getState(...args),
      putState: async () => {
        throw new SpurError('CONFLICT', 'raced');
      },
      deleteState: async () => {
        throw new SpurError('CONFLICT', 'raced');
      },
    };
    const state = createChannelStateStore(racing, clock, TENANT);
    expect(await state.takeLease(CHANNEL_ID, 'a', 30)).toBe(false);
    const real = createChannelStateStore(tracking, clock, TENANT);
    await real.takeLease(CHANNEL_ID, 'a', 30);
    await expect(state.releaseLease(CHANNEL_ID, 'a')).resolves.toBeUndefined();
    const broken = createChannelStateStore(
      {
        ...tracking,
        getState: (...args) => tracking.getState(...args),
        putState: async () => Promise.reject(new SpurError('INTERNAL', 'down')),
      },
      clock,
      TENANT,
    );
    await expect(broken.takeLease('other', 'a', 30)).rejects.toThrow('down');
  });

  it('Q-049 remembers remote files by id, size and modified time, with hashed keys', async () => {
    const { tracking, state } = make();
    const id = 'in/file#1.edi';
    const at = new Date('2026-06-01T09:00:00Z');
    expect(await state.isRemembered(CHANNEL_ID, id, 10, at)).toBe(false);
    await state.remember(CHANNEL_ID, id, 10, at);
    expect(await state.isRemembered(CHANNEL_ID, id, 10, at)).toBe(true);
    expect(await state.isRemembered(CHANNEL_ID, id, 11, at)).toBe(false);
    expect(await state.isRemembered(CHANNEL_ID, id, 10, new Date(at.getTime() + 1))).toBe(false);
    await state.remember(CHANNEL_ID, 'nometa');
    expect(await state.isRemembered(CHANNEL_ID, 'nometa')).toBe(true);
    const entry = await tracking.getState(
      TENANT,
      `${CHANNEL_STATE_NAMESPACE_PREFIX}${CHANNEL_ID}`,
      `seen.${remoteIdHash(id)}`,
    );
    expect(entry?.value).toEqual({ size: 10, modifiedAt: at.getTime() });
  });

  it('Q-049 stores the last listing, capped to stay under the state size limit', async () => {
    const { state } = make();
    expect((await state.getLastListing(CHANNEL_ID)).size).toBe(0);
    const files = Array.from({ length: MAX_LISTING_ENTRIES + 10 }, (_, i) => ({
      remoteId: `in/${i}.edi`,
      size: i,
      modifiedAt: new Date(1_700_000_000_000 + i),
    }));
    await state.putLastListing(CHANNEL_ID, [...files, { remoteId: 'bare' }]);
    const listing = await state.getLastListing(CHANNEL_ID);
    expect(listing.size).toBe(MAX_LISTING_ENTRIES);
    expect(listing.get(remoteIdHash('in/3.edi'))).toEqual({
      size: 3,
      modifiedAt: 1_700_000_000_003,
    });
    await state.putLastListing(CHANNEL_ID, [{ remoteId: 'bare' }]);
    expect((await state.getLastListing(CHANNEL_ID)).get(remoteIdHash('bare'))).toEqual({
      size: null,
      modifiedAt: null,
    });
  });

  it('REQ-CH-011 counts consecutive failures and records the last success', async () => {
    const { clock, state } = make();
    expect(await state.getHealth(CHANNEL_ID)).toEqual({
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastErrorCode: null,
    });
    await state.recordPollFailure(CHANNEL_ID, 'CHANNEL_AUTH');
    const two = await state.recordPollFailure(CHANNEL_ID, 'CHANNEL_UNREACHABLE');
    expect(two).toMatchObject({ consecutiveFailures: 2, lastErrorCode: 'CHANNEL_UNREACHABLE' });
    clock.advanceSeconds(5);
    const ok = await state.recordPollSuccess(CHANNEL_ID);
    expect(ok).toMatchObject({ consecutiveFailures: 0, lastSuccessAt: '2026-06-01T10:00:05.000Z' });
  });

  it('REQ-CH-011 concurrent health updates retry on CONFLICT and lose no count', async () => {
    const { state } = make();
    await Promise.all(Array.from({ length: 4 }, () => state.recordPollFailure(CHANNEL_ID, 'X')));
    expect((await state.getHealth(CHANNEL_ID)).consecutiveFailures).toBe(4);
  });

  it('Q-049 a malformed state entry fails with INTERNAL', async () => {
    const { tracking, state } = make();
    await tracking.putState(
      TENANT,
      { namespace: `${CHANNEL_STATE_NAMESPACE_PREFIX}${CHANNEL_ID}`, key: 'health', value: 'junk' },
      null,
    );
    await expect(state.getHealth(CHANNEL_ID)).rejects.toMatchObject({ code: 'INTERNAL' });
  });
});
