import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { tenantEmailDomain, tenantIdentityProvider } from '../../schema/index.ts';
import type { Database } from '../client.ts';
import type { TenantTx } from '../tenant.ts';

// Tenant identity providers and email domains (WP-809, CR-091, REQ-SEC-016). Tenant reads and
// writes run in a `withTenant` transaction under row-level security; sign-in discovery goes
// through the security-definer function of migration 0009 only.

export type IdentityProviderKind = 'saml' | 'oidc';

export interface IdentityProviderRow {
  tenantId: string;
  name: string;
  type: IdentityProviderKind;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailDomainRow {
  domain: string;
  tenantId: string;
  txtToken: string;
  verifiedAt: Date | null;
  createdAt: Date;
}

export interface IdentityProvidersRepository {
  /** The transaction tenant's provider, locked to the end of the transaction; null when none. */
  lockProvider(tx: TenantTx): Promise<IdentityProviderRow | null>;
  provider(tx: TenantTx): Promise<IdentityProviderRow | null>;
  /** Inserts the provider, or changes its type; `enabled` is kept on a change. */
  upsertProvider(
    tx: TenantTx,
    row: { tenantId: string; name: string; type: IdentityProviderKind; now: Date },
  ): Promise<IdentityProviderRow>;
  setEnabled(tx: TenantTx, enabled: boolean, now: Date): Promise<IdentityProviderRow | null>;
  /** Deletes the provider and every domain claimed for it. */
  deleteProvider(tx: TenantTx): Promise<void>;
  /** The tenant's domains, by name. */
  domains(tx: TenantTx): Promise<EmailDomainRow[]>;
  /** Claims a lower-cased domain; an existing claim of the tenant is returned unchanged. */
  claimDomain(
    tx: TenantTx,
    row: { tenantId: string; domain: string; txtToken: string; now: Date },
  ): Promise<EmailDomainRow>;
  /**
   * Marks the tenant's claim verified. Rejects with Postgres' unique violation (23505) when
   * another tenant verified the domain first.
   */
  markVerified(tx: TenantTx, domain: string, now: Date): Promise<EmailDomainRow | null>;
  /** The provider name for a verified domain whose provider is enabled, or null (definer). */
  providerForDomain(domain: string): Promise<string | null>;
}

/** A tenant provider as the reconcile sees it (WP-810b): its name and flag, nothing else. */
export interface ReconcileProviderRow {
  name: string;
  enabled: boolean;
}

const reconcileRows = z.array(z.object({ name: z.string(), enabled: z.boolean() }));

/**
 * WP-810b: every tenant's provider name and enabled flag, by name, through the security-definer
 * function of migration 0011 (not tenant-bound, so it sees every row despite row-level security).
 * Pass the transaction that holds the provider-list lock.
 */
export async function providersForReconcile(
  db: Pick<Database, 'execute'>,
): Promise<ReconcileProviderRow[]> {
  const { rows } = await db.execute(
    sql`SELECT name, enabled FROM tenant_identity_providers_for_reconcile()`,
  );
  return reconcileRows.parse(rows);
}

const toProvider = (r: typeof tenantIdentityProvider.$inferSelect): IdentityProviderRow => ({
  ...r,
  type: r.type === 'saml' ? 'saml' : 'oidc',
});

export function createIdentityProvidersRepository(db: Database): IdentityProvidersRepository {
  const one = async <T>(rows: Promise<T[]>): Promise<T | null> => (await rows)[0] ?? null;
  return {
    async lockProvider(tx) {
      const row = await one(tx.select().from(tenantIdentityProvider).for('update'));
      return row === null ? null : toProvider(row);
    },
    async provider(tx) {
      const row = await one(tx.select().from(tenantIdentityProvider));
      return row === null ? null : toProvider(row);
    },
    async upsertProvider(tx, { tenantId, name, type, now }) {
      const [row] = await tx
        .insert(tenantIdentityProvider)
        .values({ tenantId, name, type, enabled: false, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: tenantIdentityProvider.tenantId,
          set: { type, updatedAt: now },
        })
        .returning();
      return toProvider(row as typeof tenantIdentityProvider.$inferSelect);
    },
    async setEnabled(tx, enabled, now) {
      const row = await one(
        tx.update(tenantIdentityProvider).set({ enabled, updatedAt: now }).returning(),
      );
      return row === null ? null : toProvider(row);
    },
    async deleteProvider(tx) {
      await tx.delete(tenantEmailDomain);
      await tx.delete(tenantIdentityProvider);
    },
    domains: (tx) => tx.select().from(tenantEmailDomain).orderBy(asc(tenantEmailDomain.domain)),
    async claimDomain(tx, { tenantId, domain, txtToken, now }) {
      await tx
        .insert(tenantEmailDomain)
        .values({ tenantId, domain, txtToken, createdAt: now })
        .onConflictDoNothing();
      const [row] = await tx
        .select()
        .from(tenantEmailDomain)
        .where(eq(tenantEmailDomain.domain, domain));
      return row as EmailDomainRow;
    },
    markVerified: (tx, domain, now) =>
      one(
        tx
          .update(tenantEmailDomain)
          .set({ verifiedAt: now })
          .where(eq(tenantEmailDomain.domain, domain))
          .returning(),
      ),
    async providerForDomain(domain) {
      const { rows } = await db.execute(
        sql`SELECT tenant_identity_provider_for_domain(${domain}) AS name`,
      );
      return z.object({ name: z.string().nullable() }).parse(rows[0]).name;
    },
  };
}
