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

export interface ApiKeysRepository {
  /** Every key of the transaction's tenant, revoked ones included, by id (creation order). */
  list(tx: TenantTx): Promise<ApiKeyRow[]>;
  get(tx: TenantTx, id: string): Promise<ApiKeyRow | null>;
  insert(tx: TenantTx, row: NewApiKeyRow): Promise<ApiKeyRow>;
  /** Sets `revoked_at` unless it is already set; returns the key as it is afterwards. */
  revoke(tx: TenantTx, id: string, at: Date): Promise<ApiKeyRow | null>;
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
  };
}
