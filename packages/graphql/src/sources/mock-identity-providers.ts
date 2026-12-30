import { forbidden } from '../errors.ts';
import {
  DOMAIN_LIMIT_MESSAGE,
  DOMAIN_NOT_CLAIMED_MESSAGE,
  DOMAIN_TAKEN_MESSAGE,
  emailDomainAudit,
  emailDomainRec,
  identityProviderAudit,
  identityProviderName,
  MAX_EMAIL_DOMAINS,
  newTxtToken,
  PROVIDER_MISSING_MESSAGE,
} from '../identity-providers.ts';
import type { MockIdentityProviderRec, TenantIdentityProviderRec, World } from '../records.ts';
import type { IdentityProvidersSource } from './index.ts';

const toRec = ({ name: _, ...rec }: MockIdentityProviderRec): TenantIdentityProviderRec => ({
  ...rec,
  domains: rec.domains.map((d) => ({ ...d })),
});
const refuse = (field: string, code: string, message: string) => ({
  errors: [{ field: [field], code, message }],
});

/**
 * Identity providers of the mock world (CR-091). No identity service is called, and a claimed
 * domain verifies without DNS unless another tenant verified it first.
 */
export function mockIdentityProvidersSource(
  world: World,
  tenantId: string | null,
): IdentityProvidersSource {
  const all = () => {
    world.identityProviders ??= {};
    return world.identityProviders;
  };
  const tenant = () => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
  const mine = () => all()[tenant()] ?? null;
  const missing = () => refuse('provider', 'NOT_FOUND', PROVIDER_MISSING_MESSAGE);
  return {
    get: async () => {
      const p = mine();
      return p === null ? null : toRec(p);
    },
    async set(input, record) {
      const before = mine();
      const after: MockIdentityProviderRec = {
        name: identityProviderName(tenant()),
        type: input.type,
        enabled: before?.enabled ?? false,
        domains: before?.domains ?? [],
      };
      all()[tenant()] = after;
      const action = 'setTenantIdentityProvider';
      await record(
        identityProviderAudit(action, tenant(), before && toRec(before), toRec(after), {
          url: input.url,
        }),
      );
      return { ok: toRec(after) };
    },
    async setEnabled(enabled, record) {
      const p = mine();
      if (p === null) return missing();
      const before = toRec(p);
      p.enabled = enabled;
      await record(
        identityProviderAudit('setTenantIdentityProviderEnabled', tenant(), before, toRec(p)),
      );
      return { ok: toRec(p) };
    },
    async remove(record) {
      const p = mine();
      if (p === null) return missing();
      delete all()[tenant()];
      await record(identityProviderAudit('removeTenantIdentityProvider', tenant(), toRec(p), null));
      return { ok: null };
    },
    async claimDomain(domain, record) {
      const p = mine();
      if (p === null) return missing();
      if (!p.domains.some((d) => d.domain === domain)) {
        if (p.domains.length >= MAX_EMAIL_DOMAINS) {
          return refuse('domain', 'LIMIT_EXCEEDED', DOMAIN_LIMIT_MESSAGE);
        }
        p.domains.push(emailDomainRec({ domain, txtToken: newTxtToken(), verified: false }));
        p.domains.sort((a, b) => a.domain.localeCompare(b.domain));
        await record(emailDomainAudit('claimEmailDomain', tenant(), domain));
      }
      return { ok: toRec(p) };
    },
    async verifyDomain(domain, record) {
      const p = mine();
      if (p === null) return missing();
      const claim = p.domains.find((d) => d.domain === domain);
      if (claim === undefined) return refuse('domain', 'NOT_FOUND', DOMAIN_NOT_CLAIMED_MESSAGE);
      if (claim.verified) return { ok: toRec(p) };
      const taken = Object.entries(all()).some(
        ([id, other]) =>
          id !== tenantId && other.domains.some((d) => d.domain === domain && d.verified),
      );
      if (taken) return refuse('domain', 'CONFLICT', DOMAIN_TAKEN_MESSAGE);
      claim.verified = true;
      await record(emailDomainAudit('verifyEmailDomain', tenant(), domain));
      return { ok: toRec(p) };
    },
    signInOptions: async (domain) => {
      const owner = Object.values(all()).find(
        (p) => p.enabled && p.domains.some((d) => d.domain === domain && d.verified),
      );
      return domain === '' || owner === undefined ? null : owner.name;
    },
  };
}
