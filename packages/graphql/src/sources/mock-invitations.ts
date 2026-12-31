import { type ClockLike, newId } from '@spur/domain';
import { normalizeScope } from '../admin-helpers.ts';
import { forbidden } from '../errors.ts';
import {
  hashInvitationToken,
  INVITATION_PENDING_MESSAGE,
  INVITATION_TTL_MS,
  invitationAcceptedAudit,
  invitationCreatedAudit,
  invitationResentAudit,
  invitationRevokedAudit,
  invitationTokenMatches,
  invitationUsableBy,
  newInvitationToken,
} from '../invitations.ts';
import type { InvitationRec, MockInvitationRec, World } from '../records.ts';
import type { InvitationsSource } from './index.ts';

const toRec = ({ tokenHash: _, acceptedAt: __, revokedAt: ___, ...rec }: MockInvitationRec) =>
  ({ ...rec }) as InvitationRec;

/**
 * Invitations of the mock world (CR-089). No email is sent and no daily limit applies: the
 * Postgres source does both (apps/api).
 */
export function mockInvitationsSource(
  world: World,
  tenantId: string | null,
  clock: ClockLike,
): InvitationsSource {
  const all = () => {
    world.invitations ??= [];
    return world.invitations;
  };
  const pending = (id: string) =>
    all().find(
      (i) =>
        i.id === id && i.tenantId === tenantId && i.acceptedAt === null && i.revokedAt === null,
    );
  const expiry = () => new Date(clock.now().getTime() + INVITATION_TTL_MS).toISOString();
  // WP-810: `only` is the tenant whose provider the caller signed in through.
  const byToken = (token: string, email: string, only?: string) =>
    all().find(
      (i) =>
        invitationTokenMatches(token, i.tokenHash) &&
        invitationUsableBy(i, email, clock.now()) &&
        (only === undefined || i.tenantId === only),
    );
  return {
    list: async () =>
      all()
        .filter((i) => i.tenantId === tenantId && i.acceptedAt === null && i.revokedAt === null)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map(toRec),
    async create({ email, role, scope, invitedById }, record) {
      if (tenantId === null) throw forbidden('Choose a tenant first');
      const earlier = all().find(
        (i) =>
          i.tenantId === tenantId &&
          i.email === email &&
          i.acceptedAt === null &&
          i.revokedAt === null,
      );
      if (earlier !== undefined && new Date(earlier.expiresAt) > clock.now()) {
        return {
          errors: [{ field: ['email'], code: 'CONFLICT', message: INVITATION_PENDING_MESSAGE }],
        };
      }
      if (earlier !== undefined) {
        // Q-1014 point 3: an expired invitation is not pending; the new one replaces it.
        earlier.revokedAt = clock.now().toISOString();
        await record(invitationRevokedAudit(toRec(earlier)));
      }
      const row: MockInvitationRec = {
        id: newId(clock),
        tenantId,
        email,
        role,
        scope: scope === null ? null : normalizeScope(scope),
        invitedById,
        createdAt: clock.now().toISOString(),
        expiresAt: expiry(),
        tokenHash: hashInvitationToken(newInvitationToken()),
        acceptedAt: null,
        revokedAt: null,
      };
      all().push(row);
      await record(invitationCreatedAudit(toRec(row)));
      return { ok: toRec(row) };
    },
    async resend(id, _mail, record) {
      const row = pending(id);
      if (row === undefined) return null;
      const before = toRec(row);
      row.tokenHash = hashInvitationToken(newInvitationToken());
      row.expiresAt = expiry();
      await record(invitationResentAudit(before, toRec(row)));
      return { ok: toRec(row) };
    },
    async revoke(id, record) {
      const row = pending(id);
      if (row === undefined) return null;
      row.revokedAt = clock.now().toISOString();
      await record(invitationRevokedAudit(toRec(row)));
      return toRec(row);
    },
    async preview(token, email, onlyTenantId) {
      const row = byToken(token, email, onlyTenantId);
      const tenant = world.tenants.find((t) => t.id === row?.tenantId);
      if (row === undefined || tenant === undefined) return null;
      return { tenantName: tenant.name, role: row.role, expiresAt: row.expiresAt };
    },
    async accept(token, user, record) {
      const row = byToken(token, user.email, user.onlyTenantId);
      const tenant = world.tenants.find((t) => t.id === row?.tenantId);
      if (row === undefined || tenant === undefined) return null;
      let membership = world.memberships.find(
        (m) => m.tenantId === row.tenantId && m.userId === user.id,
      );
      if (membership === undefined) {
        // CR-090: a new membership gets the invitation's scope.
        membership = {
          tenantId: row.tenantId,
          userId: user.id,
          role: row.role,
          scope: row.scope ?? null,
        };
        world.memberships.push(membership);
      }
      row.acceptedAt = clock.now().toISOString();
      await record(invitationAcceptedAudit(toRec(row), user.id, membership.role), row.tenantId);
      return { invitation: toRec(row), membership, tenant };
    },
  };
}
