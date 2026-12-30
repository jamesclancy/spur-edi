import { idSchema } from '@spur/domain';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { apiKey } from '../../schema/index.ts';
import type { TenantTx } from '../tenant.ts';

// API key repository (WP-505, REQ-SEC-005, Q-071). Runs in `withTenant` transactions, so RLS
// limits it to one tenant. Only the salted hash is stored; no read here returns it.

/** An `api_key` row without its hash. */
export interface ApiKeyRow {
  id: string;
  name: string;
  scopes: string[];
  createdBy: string;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

export interface NewApiKeyRow {
  id: string;
  tenantId: string;
  name: string;
  /** From `hashApiKey`; never the raw key. */
  keyHash: string;
  scopes: string[];
  createdBy: string;
}

/** A key revoked by `revokeByCreator`: the row before and after, neither with the hash. */
export interface RevokedApiKey {
  before: ApiKeyRow;
  after: ApiKeyRow;
}

export interface ApiKeysRepository {
  /** Every key of the transaction's tenant, revoked ones included, by id (creation order). */
  list(tx: TenantTx): Promise<ApiKeyRow[]>;
  get(tx: TenantTx, id: string): Promise<ApiKeyRow | null>;
  insert(tx: TenantTx, row: NewApiKeyRow): Promise<ApiKeyRow>;
  /** Sets `revoked_at` unless it is already set; returns the key as it is afterwards. */
  revoke(tx: TenantTx, id: string, at: Date): Promise<ApiKeyRow | null>;
  /**
   * Sets `revoked_at` on the keys of `tenantId` created by `createdBy` that are not yet revoked,
   * in one statement (WP-841, member removal). The statement names the tenant as well as running
   * under RLS (WP-841b, section 15 "tenancy is enforced twice"), so a tenant other than the
   * transaction's matches nothing. Keys already revoked keep their time. Returns each key it
   * revoked, before and after, by id; none for a malformed tenant id or user id.
   */
  revokeByCreator(
    tx: TenantTx,
    tenantId: string,
    createdBy: string,
    at: Date,
  ): Promise<RevokedApiKey[]>;
}

const columns = {
  id: apiKey.id,
  name: apiKey.name,
  scopes: apiKey.scopes,
  createdBy: apiKey.createdBy,
  lastUsedAt: apiKey.lastUsedAt,
  revokedAt: apiKey.revokedAt,
};

export function createApiKeysRepository(): ApiKeysRepository {
  const get = async (tx: TenantTx, id: string) => {
    if (!idSchema.safeParse(id).success) return null;
    const [row] = await tx.select(columns).from(apiKey).where(eq(apiKey.id, id));
    return row ?? null;
  };
  return {
    list: (tx) => tx.select(columns).from(apiKey).orderBy(asc(apiKey.id)),
    get,
    async insert(tx, row) {
      const [inserted] = await tx.insert(apiKey).values(row).returning(columns);
      // A returning insert of one row gives one row.
      return inserted as ApiKeyRow;
    },
    async revoke(tx, id, at) {
      if (!idSchema.safeParse(id).success) return null;
      await tx
        .update(apiKey)
        .set({ revokedAt: at })
        .where(and(eq(apiKey.id, id), isNull(apiKey.revokedAt)));
      return get(tx, id);
    },
    async revokeByCreator(tx, tenantId, createdBy, at) {
      if (!idSchema.safeParse(tenantId).success || !idSchema.safeParse(createdBy).success) {
        return [];
      }
      const revoked = await tx
        .update(apiKey)
        .set({ revokedAt: at })
        .where(
          and(
            eq(apiKey.tenantId, tenantId),
            eq(apiKey.createdBy, createdBy),
            isNull(apiKey.revokedAt),
          ),
        )
        .returning(columns);
      // Only live keys were updated, so before each one differed only in `revoked_at`.
      return revoked
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((after) => ({ before: { ...after, revokedAt: null }, after }));
    },
  };
}
