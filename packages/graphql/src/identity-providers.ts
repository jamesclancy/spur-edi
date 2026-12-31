import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AuditEntry } from './audit.ts';
import type { EmailDomainRec, TenantIdentityProviderRec } from './records.ts';

// Tenant identity providers (WP-809, CR-091, REQ-SEC-016, Q-967): the rules the mock and database
// sources share. The client secret goes to the IdentityProviderAdmin port only; no helper here
// takes it, so no audit entry, record or message can hold it.

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * The provider name Spur generates for a tenant (CR-091 section 1): `spur-` and the tenant id's
 * 16 bytes in lower-case base32, 31 characters within Cognito's 32. A hex prefix would not fit
 * the whole id, and ids that differ only at the end would share it. SPEC-Q-1067
 */
export function identityProviderName(tenantId: string): string {
  const hex = tenantId.replace(/-/g, '').toLowerCase();
  let bits = '';
  for (const digit of hex) bits += Number.parseInt(digit, 16).toString(2).padStart(4, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) {
    out += BASE32[Number.parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  }
  return `spur-${out}`;
}

/**
 * WP-810, REQ-SEC-016: the tenant a provider name binds its users to. Undefined for no provider
 * or a platform provider (CDK refuses `spur-` names for those); the tenant id for a tenant
 * provider's name; null for a `spur-` name that is not one Spur generates, which binds to no
 * tenant at all (fail closed).
 */
export function boundTenantOf(provider: string | undefined): string | null | undefined {
  if (provider === undefined || !provider.toLowerCase().startsWith('spur-')) return undefined;
  const body = provider.slice(5).toLowerCase();
  if (body.length !== 26) return null;
  let bits = '';
  for (const char of body) {
    const value = BASE32.indexOf(char);
    if (value < 0) return null;
    bits += value.toString(2).padStart(5, '0');
  }
  const hex = Array.from({ length: 32 }, (_, i) =>
    Number.parseInt(bits.slice(i * 4, i * 4 + 4), 2).toString(16),
  ).join('');
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  // Only the canonical encoding: the two padding bits must be zero.
  return identityProviderName(id) === `spur-${body}` ? id : null;
}

/** The scopes Spur asks an OIDC provider for: the verified email is all it needs (CR-039). */
export const OIDC_SCOPES = 'openid email profile';

/** CR-091: at most this many domains per tenant. */
export const MAX_EMAIL_DOMAINS = 20;

/** CR-091 section 5: https only, and no user name or password in the URL. */
export const providerUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .pipe(z.url({ protocol: /^https$/, error: 'Must be an https URL' }))
  .refine((u) => {
    const url = URL.parse(u);
    return url === null || (url.username === '' && url.password === '');
  }, 'Must not contain a user name or password');

/** A lower-cased DNS name of two or more labels, with a letter-only or punycode top label. */
export const emailDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/,
    'Not a domain name',
  );

/** The TXT record that proves control of `domain` (CR-091 section 5). */
export const txtRecordName = (domain: string) => `_spur-verify.${domain}`;
export const txtRecordValue = (token: string) => `spur-verify=${token}`;
/** 32 random bytes: what the TXT record must hold. Public once published; it proves control. */
export const newTxtToken = () => randomBytes(32).toString('base64url');

export const emailDomainRec = (row: {
  domain: string;
  txtToken: string;
  verified: boolean;
}): EmailDomainRec => ({
  domain: row.domain,
  verified: row.verified,
  txtRecordName: txtRecordName(row.domain),
  txtRecordValue: txtRecordValue(row.txtToken),
});

/**
 * The domain of an email for sign-in discovery, or '' for anything that is not an email. The
 * lookup still runs for '', so every input costs the same (WP-809 AC4).
 */
export function signInDomainOf(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0 || email.length > 320) return '';
  const parsed = emailDomainSchema.safeParse(email.slice(at + 1));
  return parsed.success ? parsed.data : '';
}

export const PROVIDER_MISSING_MESSAGE = 'Set up an identity provider first';
export const DOMAIN_NOT_CLAIMED_MESSAGE = 'Claim this domain first';
export const DOMAIN_TAKEN_MESSAGE = 'This domain is verified by another tenant';
export const DOMAIN_TXT_MISSING_MESSAGE = 'The TXT record was not found with the expected value';
export const DOMAIN_LIMIT_MESSAGE = `A tenant can claim at most ${MAX_EMAIL_DOMAINS} domains`;
export const PROVIDERS_NOT_CONFIGURED = 'Identity providers are not configured on this server';

/** The audit image of a provider: type, state and the URL, never a secret (REQ-SEC-016). */
const image = (p: TenantIdentityProviderRec | null, extra: Record<string, unknown> = {}) =>
  p === null ? null : { type: p.type, enabled: p.enabled, ...extra };

/** Every provider change, entity `tenantIdentityProvider` keyed by the tenant (REQ-SEC-008). */
export function identityProviderAudit(
  action: string,
  tenantId: string,
  before: TenantIdentityProviderRec | null,
  after: TenantIdentityProviderRec | null,
  extra: Record<string, unknown> = {},
): AuditEntry {
  return {
    action,
    entityType: 'tenantIdentityProvider',
    entityId: tenantId,
    before: image(before),
    after: after === null ? null : image(after, extra),
  };
}

/** `claimEmailDomain` and `verifyEmailDomain`, entity `emailDomain` keyed by the tenant. */
export function emailDomainAudit(
  action: 'claimEmailDomain' | 'verifyEmailDomain',
  tenantId: string,
  domain: string,
): AuditEntry {
  return {
    action,
    entityType: 'emailDomain',
    entityId: tenantId,
    after: { domain, verified: action === 'verifyEmailDomain' },
  };
}
