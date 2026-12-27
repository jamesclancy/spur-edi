import type { As2AgreementInput, As2TwinTransfer } from '@spur/adapters-aws';

// WP-608h: the `as2` twin's target config and a fake Transfer Family helper for runner tests.

/** A `twins.as2` of the target config (fictional ids). */
export const AS2 = {
  region: 'eu-west-1',
  serverId: 's-0123456789abcdef0',
  partnerConnectorId: 'c-0123456789abcdef1',
  spurConnectorId: 'c-0123456789abcdef2',
  localProfileId: 'p-0123456789abcdef3',
  partnerProfileId: 'p-0123456789abcdef4',
  accessRoleArn: 'arn:aws:iam::123456789012:role/spur-staging-transfer-access',
  inboxBucket: 'spur-staging-payloads',
  dropBucket: 'spur-staging-as2-drop',
  dropPrefix: 'drop/',
  receivedBucket: 'spur-staging-as2-received',
  receivedPrefix: 'received/',
};

/** The rest of a target config. */
export const AS2_BASE = {
  apiUrl: 'https://api.staging.example.test/graphql',
  migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
  runnerEmail: 'holdout-runner@example.test',
};

export interface FakeTransfer extends As2TwinTransfer {
  /** Live agreements by id. */
  agreements: Map<string, As2AgreementInput>;
  transfers: { connectorId: string; paths: readonly string[] }[];
  failing: { create: boolean; delete: boolean };
  deletes: number;
}

/**
 * Agreements kept in memory and transfers recorded; `onTransfer` plays the partner connector
 * and Spur's server (it gets the live agreements).
 */
export function fakeTransfer(
  onTransfer?: (
    paths: readonly string[],
    agreements: ReadonlyMap<string, As2AgreementInput>,
  ) => Promise<void>,
): FakeTransfer {
  let next = 0;
  const fake: FakeTransfer = {
    agreements: new Map(),
    transfers: [],
    failing: { create: false, delete: false },
    deletes: 0,
    async startTransfer(connectorId, paths) {
      fake.transfers.push({ connectorId, paths });
      await onTransfer?.(paths, fake.agreements);
      return `t-${fake.transfers.length}`;
    },
    async createAgreement(input) {
      if (fake.failing.create) throw new Error(`refused on ${input.serverId}`);
      const id = `a-${(next++).toString(16).padStart(17, '0')}`;
      fake.agreements.set(id, input);
      return id;
    },
    async deleteAgreement(serverId, id) {
      fake.deletes++;
      if (fake.failing.delete) throw new Error(`refused ${id} on ${serverId}`);
      fake.agreements.delete(id);
    },
  };
  return fake;
}
