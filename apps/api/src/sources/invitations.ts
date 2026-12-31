import {
  type Database,
  type InvitationRow,
  type InvitationsRepository,
  type TenantTx,
  withTenant,
} from '@spur/db';
import { newId, SpurError } from '@spur/domain';
import {
  forbidden,
  hashInvitationToken,
  INVITATION_DAILY_LIMIT_MESSAGE,
  INVITATION_EMAILS_PER_DAY,
  INVITATION_PENDING_MESSAGE,
  INVITATION_TTL_MS,
  INVITATIONS_NOT_CONFIGURED,
  INVITATIONS_STATE_NAMESPACE,
  type InvitationMail,
  type InvitationRec,
  type InvitationsSource,
  invitationAcceptedAudit,
  invitationCreatedAudit,
  invitationEmail,
  invitationEmailKey,
  invitationLink,
  invitationResentAudit,
  invitationRevokedAudit,
  invitationTokenMatches,
  invitationUsableBy,
  newInvitationToken,
  type UserErrorShape,
} from '@spur/graphql';
import type { Clock, Mailer, TrackingStore } from '@spur/ports';
import { isUniqueViolation } from './config-shared.ts';

export interface InvitationsDeps {
  db: Database;
  invitations: InvitationsRepository;
  tracking: Pick<TrackingStore, 'incrementState'>;
  mailer: Mailer;
  clock: Clock;
  /**
   * The console's base URL for invitation links, a deployment setting (WP-804 deliverable 4).
   * Without it no invitation email can be sent, so `create` and `resend` refuse.
   */
  consoleUrl: string | null;
}

const toRec = (row: InvitationRow): InvitationRec => ({
  id: row.id,
  tenantId: row.tenantId,
  email: row.email,
  role: row.role,
  scope: row.scope,
  invitedById: row.invitedBy,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
});

const emailError = (code: string, message: string): { errors: UserErrorShape[] } => ({
  errors: [{ field: ['email'], code, message }],
});

/** Rolls the transaction back and answers user errors; it never leaves this module. */
class Refusal extends SpurError {
  readonly result: { errors: UserErrorShape[] };
  constructor(result: { errors: UserErrorShape[] }) {
    super('CONFLICT', 'Invitation refused');
    this.result = result;
  }
}

/**
 * Invitations over Postgres, the tracking store and the Mailer port (WP-804, CR-089). Tenant
 * changes run in a `withTenant` transaction with their audit row (REQ-API-008); the email is
 * the last step inside it, so an email that cannot be sent leaves no invitation behind. The
 * token is never stored, logged or audited: only its hash is (REQ-SEC-005, REQ-SEC-014).
 */
export function databaseInvitationsSource(
  deps: InvitationsDeps,
  tenantId: string | null,
): InvitationsSource {
  const { db, invitations: repo, clock } = deps;
  const tenant = () => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
  const expiry = () => new Date(clock.now().getTime() + INVITATION_TTL_MS);

  /**
   * Counts one email against the tenant's daily limit (CR-089 open point 3), then sends it. A
   * refused count sends nothing. The limit counts attempts: a count is not given back if the
   * send or the transaction later fails, as `incrementState` only adds (`by` is positive).
   * The email goes out before the transaction commits; should the commit then fail, the
   * recipient holds a link whose token was never stored and that answers NOT_FOUND.
   */
  async function countAndSend(row: InvitationRow, token: string, mail: InvitationMail) {
    if (deps.consoleUrl === null) {
      throw new Refusal(emailError('CONFIG_INVALID', INVITATIONS_NOT_CONFIGURED));
    }
    const counted = await deps.tracking.incrementState(
      row.tenantId,
      INVITATIONS_STATE_NAMESPACE,
      invitationEmailKey(clock.now()),
      { by: 1, max: INVITATION_EMAILS_PER_DAY, ttlSeconds: 2 * 24 * 60 * 60 },
    );
    if (!counted.incremented) {
      throw new Refusal(emailError('RATE_LIMITED', INVITATION_DAILY_LIMIT_MESSAGE));
    }
    const content = invitationEmail({
      link: invitationLink(deps.consoleUrl, token),
      tenantName: mail.tenantName,
      inviterName: mail.inviterName,
      role: row.role,
      expiresAt: row.expiresAt.toISOString(),
    });
    await deps.mailer.send({ to: [row.email], ...content });
  }

  const refusable = async <T>(fn: (tx: TenantTx) => Promise<T>) => {
    try {
      return await withTenant(db, tenant(), fn);
    } catch (error) {
      if (error instanceof Refusal) return error.result;
      throw error;
    }
  };

  return {
    list: () => withTenant(db, tenant(), async (tx) => (await repo.listPending(tx)).map(toRec)),
    async create({ email, role, scope, invitedById, mail }, record) {
      const token = newInvitationToken();
      try {
        return await refusable(async (tx) => {
          const earlier = await repo.pendingFor(tx, email);
          // Q-1014 point 3: an expired invitation is not pending; the new one replaces it.
          const stale = earlier === null ? null : await repo.lockPending(tx, earlier.id);
          if (stale !== null && stale.expiresAt > clock.now()) {
            throw new Refusal(emailError('CONFLICT', INVITATION_PENDING_MESSAGE));
          }
          if (stale !== null) {
            const revoked = await repo.revoke(tx, stale.id, clock.now());
            await record(invitationRevokedAudit(toRec(revoked)), tx);
          }
          const row = await repo.insert(tx, {
            id: newId(clock),
            tenantId: tenant(),
            email,
            role,
            scope,
            tokenHash: hashInvitationToken(token),
            invitedBy: invitedById,
            createdAt: clock.now(),
            expiresAt: expiry(),
          });
          await record(invitationCreatedAudit(toRec(row)), tx);
          await countAndSend(row, token, mail);
          return { ok: toRec(row) };
        });
      } catch (error) {
        // A concurrent invite of the same email won the partial unique index.
        if (isUniqueViolation(error)) return emailError('CONFLICT', INVITATION_PENDING_MESSAGE);
        throw error;
      }
    },
    resend: (id, mail, record) =>
      refusable(async (tx) => {
        const before = await repo.lockPending(tx, id);
        if (before === null) return null;
        const token = newInvitationToken();
        const after = await repo.renew(tx, id, hashInvitationToken(token), expiry());
        await record(invitationResentAudit(toRec(before), toRec(after)), tx);
        await countAndSend(after, token, mail);
        return { ok: toRec(after) };
      }),
    revoke: (id, record) =>
      withTenant(db, tenant(), async (tx) => {
        const before = await repo.lockPending(tx, id);
        if (before === null) return null;
        const after = await repo.revoke(tx, id, clock.now());
        await record(invitationRevokedAudit(toRec(after)), tx);
        return toRec(after);
      }),
    async preview(token, email, onlyTenantId) {
      const row = await usable(token, email, onlyTenantId);
      if (row === null) return null;
      const place = await withTenant(db, row.tenantId, (tx) => repo.tenantOf(tx));
      if (place === null) return null;
      return { tenantName: place.name, role: row.role, expiresAt: row.expiresAt.toISOString() };
    },
    async accept(token, user, record) {
      const row = await usable(token, user.email, user.onlyTenantId);
      if (row === null) return null;
      // The tenant comes from the row the token names (REQ-SEC-001), never from the request.
      return withTenant(db, row.tenantId, async (tx) => {
        const done = await repo.accept(tx, row.id, row.tokenHash, user.id, clock.now());
        if (done === null) return null;
        const invitation = toRec(done.invitation);
        await record(invitationAcceptedAudit(invitation, user.id, done.role), row.tenantId, tx);
        return {
          invitation,
          membership: {
            tenantId: row.tenantId,
            userId: user.id,
            role: done.role,
            scope: done.scope,
          },
          tenant: { id: row.tenantId, slug: done.tenantSlug, name: done.tenantName },
        };
      });
    },
  };

  /** The invitation of `token` when `email` may use it now; null for every other case. */
  async function usable(token: string, email: string, onlyTenantId?: string) {
    const tokenHash = hashInvitationToken(token);
    const row = await repo.byTokenHash(tokenHash);
    if (row === null || !invitationTokenMatches(token, row.tokenHash)) return null;
    // WP-810 (REQ-SEC-014): a user of a tenant's provider uses that tenant's invitations only.
    if (onlyTenantId !== undefined && row.tenantId !== onlyTenantId) return null;
    return invitationUsableBy(row, email, clock.now()) ? row : null;
  }
}
