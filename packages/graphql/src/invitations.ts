import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Role } from '@spur/domain';
import { z } from 'zod';
import type { AuditEntry } from './audit.ts';
import type { InvitationRec } from './records.ts';

// Email invitations (WP-804, CR-089, REQ-SEC-014, Q-965), shared by the resolvers and every
// InvitationsSource, so the mock and the database sources store, check and audit alike.

/** Q-965: an invitation link works for 7 days. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** CR-089 open point 3: at most 100 invitation emails per tenant per UTC day. */
export const INVITATION_EMAILS_PER_DAY = 100;
/** The state namespace of the daily email count; scripts cannot write `sys.` (CR-042). */
export const INVITATIONS_STATE_NAMESPACE = 'sys.invitations';

/** One answer for a wrong, used, revoked or expired token and for the wrong user (REQ-SEC-014). */
export const INVITATION_NOT_FOUND = 'Invitation not found';
/**
 * Q-1014 (point 3): a second invite of a pending email is a CONFLICT; an expired invitation is
 * not pending, and a new invite replaces it.
 */
export const INVITATION_PENDING_MESSAGE =
  'This email already has a pending invitation; resend or revoke it';
export const INVITATION_DAILY_LIMIT_MESSAGE = `This tenant has sent ${INVITATION_EMAILS_PER_DAY} invitation emails today (UTC); try again tomorrow`;
export const INVITATIONS_NOT_CONFIGURED = 'Invitation emails are not configured on this server';

/** 32 random bytes as base64url: 43 characters (REQ-SEC-005). */
export const invitationTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** A new token. It goes only into the email link; it is never stored or logged. */
export function newInvitationToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Fixed salt: a token is looked up by its hash before any tenant is known, so the salt cannot be
 * per row. A token holds 32 random bytes, so neither a per-row salt nor a slow hash adds anything
 * (as for API keys, R-05).
 */
const SALT = 'spur-invitation-token-v1:';
const digest = (token: string) => createHash('sha256').update(SALT).update(token, 'utf8').digest();

/** `invitation.token_hash`: `sha256$<base64url>` of the salted token. */
export function hashInvitationToken(token: string): string {
  return `sha256$${digest(token).toString('base64url')}`;
}

/** True when `token` matches the stored hash, compared in constant time. */
export function invitationTokenMatches(token: string, tokenHash: string): boolean {
  const expected = Buffer.from(hashInvitationToken(token));
  const actual = Buffer.from(tokenHash);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** The state of an invitation row that decides whether a token may still be used. */
export interface InvitationState {
  email: string;
  expiresAt: Date | string;
  acceptedAt: Date | string | null;
  revokedAt: Date | string | null;
}

/**
 * True when the invitation is pending and unexpired at `now` and `email`, the caller's verified
 * email, equals the invited one without regard to case (REQ-SEC-013, REQ-SEC-014). An empty
 * email (no verified email) never matches.
 */
export function invitationUsableBy(row: InvitationState, email: string, now: Date): boolean {
  return (
    email !== '' &&
    row.acceptedAt === null &&
    row.revokedAt === null &&
    new Date(row.expiresAt).getTime() > now.getTime() &&
    row.email.toLowerCase() === email.toLowerCase()
  );
}

/** The key of the tenant's email count for the UTC day of `now`. */
export const invitationEmailKey = (now: Date) => `emails:${now.toISOString().slice(0, 10)}`;

// -- audit (REQ-SEC-008): never the token or its hash.

// CR-090: a scoped invitation's audit images name its scope (REQ-SEC-008).
const image = (i: InvitationRec) => ({
  email: i.email,
  role: i.role,
  ...(i.scope == null ? {} : { scope: i.scope }),
  expiresAt: i.expiresAt,
});

export function invitationCreatedAudit(i: InvitationRec): AuditEntry {
  return { action: 'inviteUser', entityType: 'invitation', entityId: i.id, after: image(i) };
}

export function invitationResentAudit(before: InvitationRec, after: InvitationRec): AuditEntry {
  return {
    action: 'resendInvitation',
    entityType: 'invitation',
    entityId: after.id,
    before: image(before),
    after: image(after),
  };
}

export function invitationRevokedAudit(i: InvitationRec): AuditEntry {
  return { action: 'revokeInvitation', entityType: 'invitation', entityId: i.id, before: image(i) };
}

export function invitationAcceptedAudit(i: InvitationRec, userId: string, role: Role): AuditEntry {
  return {
    action: 'acceptInvitation',
    entityType: 'invitation',
    entityId: i.id,
    before: image(i),
    after: { ...image(i), acceptedBy: userId, memberRole: role },
  };
}

// -- email (CR-089 section 3): a fixed template; the tenant and inviter names are the only text
// from users, escaped in HTML and kept to one line in the subject.

const ROLE_LABELS: Readonly<Record<Role, string>> = {
  admin: 'Admin',
  developer: 'Developer',
  operator: 'Operator',
  viewer: 'Viewer',
};

const oneLine = (text: string, max = 200) => text.replace(/\s+/g, ' ').trim().slice(0, max);
const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

export interface InvitationEmailInput {
  /** `<console>/invite/<token>`. */
  link: string;
  tenantName: string;
  /** The inviting admin's name; empty when unknown. */
  inviterName: string;
  role: Role;
  expiresAt: string;
}

/** The link of an invitation (CR-089): the console base URL is a deployment setting. */
export const invitationLink = (consoleUrl: string, token: string) =>
  `${consoleUrl.replace(/\/+$/, '')}/invite/${token}`;

/** Subject, plain text and HTML of an invitation email. */
export function invitationEmail(input: InvitationEmailInput) {
  const tenant = oneLine(input.tenantName) || 'a tenant';
  const inviter = oneLine(input.inviterName) || 'An administrator';
  const role = ROLE_LABELS[input.role];
  const expires = `${input.expiresAt.slice(0, 16).replace('T', ' ')} UTC`;
  const text = [
    `${inviter} invited you to join ${tenant} on Spur as ${role}.`,
    '',
    `Accept the invitation: ${input.link}`,
    '',
    `Sign in with this email address to accept. The link works once and expires on ${expires}.`,
    'If you did not expect this invitation, ignore this email.',
    '',
  ].join('\n');
  const html = [
    '<!DOCTYPE html><html><body>',
    `<p>${escapeHtml(inviter)} invited you to join <strong>${escapeHtml(tenant)}</strong> on Spur as ${role}.</p>`,
    `<p><a href="${escapeHtml(input.link)}">Accept the invitation</a></p>`,
    `<p>Sign in with this email address to accept. The link works once and expires on ${expires}.</p>`,
    '<p>If you did not expect this invitation, ignore this email.</p>',
    '</body></html>',
  ].join('\n');
  return { subject: `You are invited to ${tenant} on Spur`, text, html };
}
