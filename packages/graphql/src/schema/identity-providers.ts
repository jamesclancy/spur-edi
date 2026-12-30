import { z } from 'zod';
import { builder } from '../builder.ts';
import { emailDomainSchema, providerUrlSchema, signInDomainOf } from '../identity-providers.ts';
import type { EmailDomainRec, TenantIdentityProviderRec } from '../records.ts';
import type { IdentityProviderWrite, SourceResult } from '../sources/index.ts';
import { auditIn } from './admin.ts';
import { UserError, type UserErrorShape, validate, vocabEnum } from './common.ts';

// Tenant identity providers and email domains (WP-809, CR-091, REQ-SEC-016, Q-967).

const IdentityProviderTypeEnum = vocabEnum('IdentityProviderType', ['saml', 'oidc'] as const);

const EmailDomain = builder.objectRef<EmailDomainRec>('EmailDomain').implement({
  fields: (t) => ({
    domain: t.exposeString('domain'),
    verified: t.exposeBoolean('verified'),
    txtRecordName: t.exposeString('txtRecordName'),
    txtRecordValue: t.exposeString('txtRecordValue'),
  }),
});

const TenantIdentityProvider = builder
  .objectRef<TenantIdentityProviderRec>('TenantIdentityProvider')
  .implement({
    fields: (t) => ({
      type: t.expose('type', { type: IdentityProviderTypeEnum }),
      enabled: t.exposeBoolean('enabled'),
      domains: t.expose('domains', { type: [EmailDomain] }),
    }),
  });

interface PayloadShape {
  provider: TenantIdentityProviderRec | null;
  errors: UserErrorShape[];
}

const IdentityProviderPayload = builder
  .objectRef<PayloadShape>('IdentityProviderPayload')
  .implement({
    fields: (t) => ({
      provider: t.expose('provider', { type: TenantIdentityProvider, nullable: true }),
      errors: t.expose('errors', { type: [UserError] }),
    }),
  });

const IdentityProviderInput = builder.inputType('IdentityProviderInput', {
  fields: (t) => ({
    type: t.field({ type: IdentityProviderTypeEnum, required: true }),
    url: t.string({
      required: true,
      description: 'SAML metadata URL, or OIDC issuer URL; https only.',
    }),
    clientId: t.string(),
    clientSecret: t.string({
      description:
        'Write-only; passed to the identity provider service, never stored by Spur or returned.',
    }),
  }),
});

const payloadOf = (result: SourceResult<TenantIdentityProviderRec | null>): PayloadShape =>
  'ok' in result ? { provider: result.ok, errors: [] } : { provider: null, errors: result.errors };
const refused = (errors: UserErrorShape[]): PayloadShape => ({ provider: null, errors });

const credential = (max: number) => z.string().trim().min(1, 'Required for OIDC').max(max);

/**
 * The input after CR-091's checks: an https URL without credentials; OIDC with a client id and
 * secret, SAML with neither. Messages never echo the secret.
 */
function providerWrite(input: {
  type: 'saml' | 'oidc';
  url: string;
  clientId?: string | null | undefined;
  clientSecret?: string | null | undefined;
}): { ok: true; value: IdentityProviderWrite } | { ok: false; errors: UserErrorShape[] } {
  const url = validate(providerUrlSchema, input.url, ['input', 'url']);
  if (!url.ok) return url;
  if (input.type === 'saml') {
    const extra = (['clientId', 'clientSecret'] as const).filter((k) => input[k] != null);
    if (extra.length > 0) {
      return {
        ok: false,
        errors: extra.map((k) => ({
          field: ['input', k],
          code: 'CONFIG_INVALID',
          message: 'Only an OIDC provider takes a client id or secret',
        })),
      };
    }
    return {
      ok: true,
      value: { type: 'saml', url: url.value, clientId: null, clientSecret: null },
    };
  }
  const clientId = validate(credential(256), input.clientId ?? '', ['input', 'clientId']);
  const secret = validate(credential(512), input.clientSecret ?? '', ['input', 'clientSecret']);
  const errors = [...(clientId.ok ? [] : clientId.errors), ...(secret.ok ? [] : secret.errors)];
  if (!clientId.ok || !secret.ok) return { ok: false, errors };
  return {
    ok: true,
    value: { type: 'oidc', url: url.value, clientId: clientId.value, clientSecret: secret.value },
  };
}

builder.queryFields((t) => ({
  tenantIdentityProvider: t.field({
    description: 'Admin.',
    authScopes: { admin: true },
    type: TenantIdentityProvider,
    nullable: true,
    resolve: (_, __, ctx) => ctx.sources.identityProviders.get(),
  }),
  signInOptions: t.field({
    description:
      'No authentication; rate limited. The provider to offer for this email, or null; same shape for any unknown input.',
    // CR-091: answers before sign-in; the API admits no other field without credentials.
    skipTypeScopes: true,
    authScopes: { public: true },
    type: 'String',
    nullable: true,
    args: { email: t.arg.string({ required: true }) },
    // One lookup for every input, a non-email included, so the timing says nothing (AC4).
    resolve: (_, { email }, ctx) =>
      ctx.sources.identityProviders.signInOptions(signInDomainOf(email.trim())),
  }),
}));

builder.mutationFields((t) => ({
  setTenantIdentityProvider: t.field({
    authScopes: { admin: true },
    type: IdentityProviderPayload,
    args: { input: t.arg({ type: IdentityProviderInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const write = providerWrite(input);
      if (!write.ok) return refused(write.errors);
      return payloadOf(await ctx.sources.identityProviders.set(write.value, auditIn(ctx)));
    },
  }),
  setTenantIdentityProviderEnabled: t.field({
    authScopes: { admin: true },
    type: IdentityProviderPayload,
    args: { enabled: t.arg.boolean({ required: true }) },
    resolve: async (_, { enabled }, ctx) =>
      payloadOf(await ctx.sources.identityProviders.setEnabled(enabled, auditIn(ctx))),
  }),
  removeTenantIdentityProvider: t.field({
    authScopes: { admin: true },
    type: IdentityProviderPayload,
    resolve: async (_, __, ctx) =>
      payloadOf(await ctx.sources.identityProviders.remove(auditIn(ctx))),
  }),
  claimEmailDomain: t.field({
    authScopes: { admin: true },
    type: IdentityProviderPayload,
    args: { domain: t.arg.string({ required: true }) },
    resolve: async (_, { domain }, ctx) => {
      const v = validate(emailDomainSchema, domain, ['domain']);
      if (!v.ok) return refused(v.errors);
      return payloadOf(await ctx.sources.identityProviders.claimDomain(v.value, auditIn(ctx)));
    },
  }),
  verifyEmailDomain: t.field({
    authScopes: { admin: true },
    type: IdentityProviderPayload,
    args: { domain: t.arg.string({ required: true }) },
    resolve: async (_, { domain }, ctx) => {
      const v = validate(emailDomainSchema, domain, ['domain']);
      if (!v.ok) return refused(v.errors);
      return payloadOf(await ctx.sources.identityProviders.verifyDomain(v.value, auditIn(ctx)));
    },
  }),
}));
