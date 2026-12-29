import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CompiledConfig, ConfigSnapshots } from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

export interface ConfigSnapshotsHarness {
  snapshots: ConfigSnapshots;
}

const TENANT_A = '0190a000-0000-7000-8000-00000000000a';
const TENANT_B = '0190a000-0000-7000-8000-00000000000b';

export function makeConfig(tenantId: string, checksum: string): CompiledConfig {
  return {
    tenantId,
    version: 0,
    checksum,
    builtAt: '2026-12-21T12:00:00.000Z',
    routes: [],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [
      { id: 'cl-1', code: 'uom', name: 'Units', columns: ['x12'], entries: { PCE: { x12: 'EA' } } },
    ],
    envelopeProfiles: [],
    partners: [],
    partnerGroups: [],
    channels: [],
    alertRules: [],
    webhooks: [],
  };
}

/** Runs `write`; a write into a frozen snapshot throws TypeError, which is allowed. */
function tryWrite(write: () => void): void {
  try {
    write();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
  }
}

/**
 * The write case of the suite (WP-323, WP-325): publishes a snapshot, changes the object given to
 * `publish`, then writes into a returned snapshot at the top level, into a nested object (a code
 * list's entries) and into a nested array (its columns). An adapter may return a full copy or a
 * shared, deep-frozen object; either way a fresh read must still hold what was published. A
 * shallow or partial copy fails. Exported so that a test can show it catches such an adapter.
 */
export async function expectSnapshotUnchangedByWrites(
  snapshots: ConfigSnapshots,
  tenantId: string = TENANT_A,
): Promise<void> {
  const config = makeConfig(tenantId, 'a1');
  await snapshots.publish(tenantId, config);
  config.checksum = 'mutated';
  const codeList = config.codeLists[0];
  if (codeList !== undefined) {
    codeList.columns.push('edifact');
    codeList.entries.PCE = { x12: 'mutated' };
  }
  const published = { ...makeConfig(tenantId, 'a1'), version: 1 };
  expect(await snapshots.current(tenantId)).toEqual(published);

  const read = await snapshots.current(tenantId);
  tryWrite(() => {
    read.checksum = 'written';
  });
  tryWrite(() => {
    read.codeLists.length = 0;
  });
  const again = await snapshots.current(tenantId);
  const nested = again.codeLists[0];
  expect(nested).toBeDefined();
  tryWrite(() => {
    const pce = nested?.entries.PCE;
    if (pce !== undefined) pce.x12 = 'written';
  });
  tryWrite(() => {
    if (nested !== undefined) nested.entries.BOX = { x12: 'BX' };
  });
  tryWrite(() => {
    nested?.columns.push('written');
  });
  tryWrite(() => {
    if (nested !== undefined) nested.columns[0] = 'written';
  });
  expect(await snapshots.current(tenantId)).toEqual(published);
}

/** REQ-ARC-003 shared ConfigSnapshots suite (REQ-ARC-006). */
export function describeConfigSnapshots(
  name: string,
  makeAdapter: AdapterFactory<ConfigSnapshotsHarness>,
  cleanup: AdapterCleanup<ConfigSnapshotsHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 ConfigSnapshots contract: ${name}`, () => {
    let h: ConfigSnapshotsHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-ARC-006 publish returns versions 1, 2, 3 per tenant independently', async () => {
      const { snapshots } = h;
      expect(await snapshots.publish(TENANT_A, makeConfig(TENANT_A, 'a1'))).toBe(1);
      expect(await snapshots.publish(TENANT_A, makeConfig(TENANT_A, 'a2'))).toBe(2);
      expect(await snapshots.publish(TENANT_B, makeConfig(TENANT_B, 'b1'))).toBe(1);
      expect(await snapshots.publish(TENANT_A, makeConfig(TENANT_A, 'a3'))).toBe(3);
      expect(await snapshots.publish(TENANT_B, makeConfig(TENANT_B, 'b2'))).toBe(2);
    });

    it('REQ-ARC-006 current returns the latest snapshot with its version', async () => {
      await h.snapshots.publish(TENANT_A, makeConfig(TENANT_A, 'a1'));
      await h.snapshots.publish(TENANT_A, makeConfig(TENANT_A, 'a2'));
      const current = await h.snapshots.current(TENANT_A);
      expect(current).toEqual({ ...makeConfig(TENANT_A, 'a2'), version: 2 });
    });

    it("REQ-ARC-006 tenant A never sees tenant B's snapshot", async () => {
      await h.snapshots.publish(TENANT_B, makeConfig(TENANT_B, 'b1'));
      await expectSpurError(h.snapshots.current(TENANT_A), 'NOT_FOUND');
      await h.snapshots.publish(TENANT_A, makeConfig(TENANT_A, 'a1'));
      expect((await h.snapshots.current(TENANT_A)).checksum).toBe('a1');
      expect((await h.snapshots.current(TENANT_B)).checksum).toBe('b1');
    });

    it('REQ-ARC-006 rejects a snapshot whose tenant id differs from the target tenant', async () => {
      await expectSpurError(
        h.snapshots.publish(TENANT_A, makeConfig(TENANT_B, 'x')),
        'CONFIG_INVALID',
      );
      await expectSpurError(h.snapshots.current(TENANT_A), 'NOT_FOUND');
    });

    it('REQ-ARC-006 WP-325 a published snapshot cannot be changed through a returned object', async () => {
      await expectSnapshotUnchangedByWrites(h.snapshots);
    });
  });
}
