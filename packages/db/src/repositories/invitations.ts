import {
  idSchema,
  type MembershipScope,
  membershipScopeSchema,
  type Role,
  roleSchema,
} from '@spur/domain';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { invitation, membership, tenant } from '../../schema/index.ts';
import type { Database } from '../client.ts';
import type { TenantTx } from '../tenant.ts';
import { normalizeScope } from './members.ts';

// Invitations repository (WP-804, CR-089, REQ-SEC-014). Tenant reads and writes run in a
// `withTenant` transaction under row-level security. Only the token's hash is stored; no read
// returns it except `byTokenHash`, whose caller compares it in constant time.

/** An `invitation` row without its token hash. */
export interface InvitationRow {
  id: string;
  tenantId: string;
  email: string;
  role: Role;
  /** CR-090: copied to the membership on accept; null is the whole tenant. */
  scope: MembershipScope | null;
  invitedBy: string;
  createdAt: Date;
  expiresAt: Date;
  acceptedAt: Date | null;
  acceptedBy: string | null;
  revokedAt: Date | null;
}

/** A row found by token hash, before a tenant is chosen. */
export interface InvitationTokenRow extends InvitationRow {
  tokenHash: string;
}

export interface NewInvitationRow {
  id: string;
  tenantId: string;
  /** Lower-cased. */
  email: string;
  role: Role;
  /** CR-090: stored normalised; null or absent is the whole tenant. */
  scope?: MembershipScope | null;
  tokenHash: string;
  invitedBy: string;
  createdAt: Date;
  expiresAt: Date;
}

/** The outcome of an accept: the invitation as accepted and the user's membership. */
export interface AcceptedInvitationRow {
  invitation: InvitationRow;
  /** The membership as it is now: the invited role, or an existing membership left unchanged. */
  role: Role;
  /** The membership's scope as it is now (CR-090); null is the whole tenant. */
  scope: MembershipScope | null;
  tenantSlug: string;
  tenantName: string;
}

export interface InvitationsRepository {
  /** Not accepted and not revoked, expired ones included, newest first. */
  listPending(tx: TenantTx): Promise<InvitationRow[]>;
  /** A pending invitation by id, locked to the end of the transaction; null otherwise. */
  lockPending(tx: TenantTx, id: string): Promise<InvitationRow | null>;
  /** The pending invitation of a lower-cased email, if any. */
  pendingFor(tx: TenantTx, email: string): Promise<InvitationRow | null>;
  insert(tx: TenantTx, row: NewInvitationRow): Promise<InvitationRow>;
  /** A new token and expiry, after `lockPending`; the old token stops matching. */
  renew(tx: TenantTx, id: string, tokenHash: string, expiresAt: Date): Promise<InvitationRow>;
  /** Sets `revoked_at`, after `lockPending`. */
  revoke(tx: TenantTx, id: string, at: Date): Promise<InvitationRow>;
  /**
   * The invitation with this token hash, through the security-definer function of migration
   * 0006, or null. Accepted, revoked and expired rows are returned too; the caller decides.
   */
  byTokenHash(tokenHash: string): Promise<InvitationTokenRow | null>;
  /** The slug and name of the transaction's tenant. */
  tenantOf(tx: TenantTx): Promise<{ slug: string; name: string } | null>;
  /**
   * Accepts a pending, unexpired invitation for `userId`, in this order: locks the row by id
   * and token hash, adds the membership with the invited role unless the user has one (left
   * unchanged), marks it accepted. Null, changing nothing, when it is no longer pending, has
   * expired, or its token was replaced by a resend after the caller looked it up.
   */
  accept(
    tx: TenantTx,
    id: string,
    tokenHash: string,
    userId: string,
    now: Date,
  ): Promise<AcceptedInvitationRow | null>;
}

const columns = {
  id: invitation.id,
  tenantId: invitation.tenantId,
  email: invitation.email,
  role: invitation.role,
  scope: invitation.scope,
  invitedBy: invitation.invitedBy,
  createdAt: invitation.createdAt,
  expiresAt: invitation.expiresAt,
  acceptedAt: invitation.acceptedAt,
  acceptedBy: invitation.acceptedBy,
  revokedAt: invitation.revokedAt,
};

const date = z.coerce.date();
const rowSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  email: z.string(),
  role: roleSchema,
  // Parsed strictly: a stored scope that cannot be read fails the read, never widens it.
  scope: membershipScopeSchema.nullable(),
  invitedBy: z.string(),
  createdAt: date,
  expiresAt: date,
  acceptedAt: date.nullable(),
  acceptedBy: z.string().nullable(),
  revokedAt: date.nullable(),
});
const toRow = (r: unknown): InvitationRow => rowSchema.parse(r);

/** The definer function answers in snake case. */
const tokenRowSchema = z
  .object({
    id: z.string(),
    tenant_id: z.string(),
    email: z.string(),
    role: roleSchema,
    scope: membershipScopeSchema.nullable(),
    token_hash: z.string(),
    invited_by: z.string(),
    created_at: date,
    expires_at: date,
    accepted_at: date.nullable(),
    accepted_by: z.string().nullable(),
    revoked_at: date.nullable(),
  })
  .transform(
    (r): InvitationTokenRow => ({
      id: r.id,
      tenantId: r.tenant_id,
      email: r.email,
      role: r.role,
      scope: r.scope,
      tokenHash: r.token_hash,
      invitedBy: r.invited_by,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      acceptedAt: r.accepted_at,
      acceptedBy: r.accepted_by,
      revokedAt: r.revoked_at,
    }),
  );

const pending = and(isNull(invitation.acceptedAt), isNull(invitation.revokedAt));

export function createInvitationsRepository(db: Database): InvitationsRepository {
  const lockPending = async (tx: TenantTx, id: string) => {
    if (!idSchema.safeParse(id).success) return null;
    const [row] = await tx
      .select(columns)
      .from(invitation)
      .where(and(eq(invitation.id, id), pending))
      .for('update');
    return row === undefined ? null : toRow(row);
  };
  /** The one row a returning insert or update by id gives. */
  const updated = (rows: unknown[]) => toRow(rows[0]);
  const tenantOf = async (tx: TenantTx) => {
    const [row] = await tx.select({ slug: tenant.slug, name: tenant.name }).from(tenant);
    return row ?? null;
  };
  return {
    async listPending(tx) {
      const rows = await tx
        .select(columns)
        .from(invitation)
        .where(pending)
        .orderBy(desc(invitation.createdAt), desc(invitation.id));
      return rows.map(toRow);
    },
    lockPending,
    async pendingFor(tx, email) {
      const [row] = await tx
        .select(columns)
        .from(invitation)
        .where(and(eq(invitation.email, email), pending));
      return row === undefined ? null : toRow(row);
    },
    async insert(tx, row) {
      const scope = row.scope == null ? null : normalizeScope(row.scope);
      return updated(
        await tx
          .insert(invitation)
          .values({ ...row, scope })
          .returning(columns),
      );
    },
    async renew(tx, id, tokenHash, expiresAt) {
      return updated(
        await tx
          .update(invitation)
          .set({ tokenHash, expiresAt })
          .where(eq(invitation.id, id))
          .returning(columns),
      );
    },
    async revoke(tx, id, at) {
      return updated(
        await tx
          .update(invitation)
          .set({ revokedAt: at })
          .where(eq(invitation.id, id))
          .returning(columns),
      );
    },
    async byTokenHash(tokenHash) {
      const { rows } = await db.execute(sql`SELECT * FROM invitation_by_token_hash(${tokenHash})`);
      return rows[0] === undefined ? null : tokenRowSchema.parse(rows[0]);
    },
    tenantOf,
    async accept(tx, id, tokenHash, userId, now) {
      if (!idSchema.safeParse(id).success) return null;
      // The token is checked again under the row lock: a resend that committed after the
      // caller's lookup has replaced the hash, so the old token no longer matches (REQ-SEC-014).
      const sameToken = and(eq(invitation.id, id), eq(invitation.tokenHash, tokenHash), pending);
      const [row] = await tx.select(columns).from(invitation).where(sameToken).for('update');
      if (row === undefined) return null;
      const locked = toRow(row);
      if (locked.expiresAt <= now) return null;
      // Q-965: an existing membership is left unchanged. A new one gets the invitation's scope
      // (CR-090, WP-807), stored as the invitation holds it.
      await tx
        .insert(membership)
        .values({ tenantId: locked.tenantId, userId, role: locked.role, scope: locked.scope })
        .onConflictDoNothing({ target: [membership.tenantId, membership.userId] });
      const [current] = await tx
        .select({ role: membership.role, scope: membership.scope })
        .from(membership)
        .where(and(eq(membership.tenantId, locked.tenantId), eq(membership.userId, userId)));
      const accepted = await updated(
        await tx
          .update(invitation)
          .set({ acceptedAt: now, acceptedBy: userId })
          .where(and(sameToken, gt(invitation.expiresAt, now)))
          .returning(columns),
      );
      const place = await tenantOf(tx);
      return {
        invitation: accepted,
        role: roleSchema.parse(current?.role),
        scope: membershipScopeSchema.nullable().parse(current?.scope ?? null),
        tenantSlug: place?.slug ?? '',
        tenantName: place?.name ?? '',
      };
    },
  };
}
