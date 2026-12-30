import { MemoryIdentityProviderAdmin } from '@spur/adapters-local';
import type {
  Database,
  EmailDomainRow,
  IdentityProviderRow,
  IdentityProvidersRepository,
} from '@spur/db';
import { SpurError } from '@spur/domain';
import { type AuditEntry, MAX_EMAIL_DOMAINS } from '@spur/graphql';
import type { IdentityProviderAdmin } from '@spur/ports';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  databaseIdentityProvidersSource,
  systemTxtResolver,
  type TxtResolver,
} from '../src/sources/identity-providers.ts';
import { clock, T } from './fakes.ts';

// Unit tests of the WP-809 source over a fake repository and transaction; the Postgres source
// under RLS is covered by identity-providers.int.test.ts.

const SAML = {
  type: 'saml' as const,
  url: 'https://idp.example/m',
  clientId: null,
  clientSecret: null,
};
const OIDC = {
  type: 'oidc' as const,
  url: 'https://login.example',
  clientId: 'c',
  clientSecret: 's3cret',
};

function fakeRepo(options: { verifyError?: unknown; lostClaim?: boolean } = {}) {
  let provider: IdentityProviderRow | null = null;
  let domains: EmailDomainRow[] = [];
  const repo: IdentityProvidersRepository = {
    lockProvider: async () => provider,
    provider: async () => provider,
    upsertProvider: async (_tx, { tenantId, name, type, now }) => {
      provider = {
        tenantId,
        name,
        type,
        enabled: provider?.enabled ?? false,
        createdAt: now,
        updatedAt: now,
      };
      return provider;
    },
    setEnabled: async (_tx, enabled) => {
      if (provider !== null) provider = { ...provider, enabled };
      return provider;
    },
    deleteProvider: async () => {
      provider = null;
      domains = [];
    },
    domains: async () => domains,
    claimDomain: async (_tx, { tenantId, domain, txtToken, now }) => {
      const row = { tenantId, domain, txtToken, verifiedAt: null, createdAt: now };
      domains = [...domains, row];
      return row;
    },
    markVerified: async (_tx, domain, now) => {
      if (options.verifyError !== undefined) throw options.verifyError;
      if (options.lostClaim) return null;
      domains = domains.map((d) => (d.domain === domain ? { ...d, verifiedAt: now } : d));
      return domains.find((d) => d.domain === domain) ?? null;
    },
    providerForDomain: async (domain) => (domain === 'acme.example' ? 'spur-x' : null),
  };
  return repo;
}

function sourceOf(
  options: {
    admin?: IdentityProviderAdmin | null;
    resolveTxt?: TxtResolver;
    tenantId?: string | null;
    repo?: IdentityProvidersRepository;
    stubTestDomains?: boolean;
  } = {},
) {
  const executed: string[] = [];
  const dialect = new PgDialect();
  const tx = {
    execute: async (query: SQL) => {
      executed.push(dialect.sqlToQuery(query).sql);
      return { rows: [] };
    },
  };
  const db = { transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as unknown as Database;
  const audits: AuditEntry[] = [];
  const record = async (entry: AuditEntry) => {
    audits.push(entry);
  };
  const resolveTxt = options.resolveTxt ?? vi.fn(async () => [] as string[][]);
  const source = databaseIdentityProvidersSource(
    {
      db,
      repo: options.repo ?? fakeRepo(),
      admin: options.admin === undefined ? new MemoryIdentityProviderAdmin() : options.admin,
      resolveTxt,
      clock,
      ...(options.stubTestDomains === undefined
        ? {}
        : { stubTestDomains: options.stubTestDomains }),
    },
    options.tenantId === undefined ? T.acme : options.tenantId,
  );
  return { source, audits, record, resolveTxt, executed };
}

const codeOf = (result: unknown) => (result as { errors?: { code: string }[] }).errors?.[0]?.code;

describe('WP-809 databaseIdentityProvidersSource', () => {
  it('WP-809 AC5 refuses before a tenant is chosen', async () => {
    const { source } = sourceOf({ tenantId: null });
    await expect(source.get()).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  it('WP-809 every change needs a provider first, and a configured service', async () => {
    const { source, record } = sourceOf();
    expect(await source.get()).toBeNull();
    for (const result of [
      await source.setEnabled(true, record),
      await source.remove(record),
      await source.claimDomain('acme.example', record),
      await source.verifyDomain('acme.example', record),
    ]) {
      expect(codeOf(result)).toBe('NOT_FOUND');
    }
    const none = sourceOf({ admin: null });
    expect(codeOf(await none.source.set(SAML, none.record))).toBe('CONFIG_INVALID');
  });

  it('WP-809 AC1 a refused provider is a UserError naming the URL; other failures throw', async () => {
    const refused = { upsert: async () => Promise.reject(new SpurError('CONFIG_INVALID', 'no')) };
    const r = sourceOf({ admin: refused as unknown as IdentityProviderAdmin });
    expect(await r.source.set(OIDC, r.record)).toMatchObject({
      errors: [{ field: ['input', 'url'], code: 'CONFIG_INVALID' }],
    });
    const down = { upsert: async () => Promise.reject(new SpurError('INTERNAL', 'down')) };
    const d = sourceOf({ admin: down as unknown as IdentityProviderAdmin });
    await expect(d.source.set(SAML, d.record)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('WP-809 AC1 set, enable and remove audit without the secret', async () => {
    const { source, audits, record } = sourceOf();
    expect(await source.set(OIDC, record)).toEqual({
      ok: { type: 'oidc', enabled: false, domains: [] },
    });
    expect(await source.setEnabled(true, record)).toMatchObject({ ok: { enabled: true } });
    expect((await source.set(SAML, record)) as unknown).toMatchObject({
      ok: { type: 'saml', enabled: true },
    });
    expect(await source.get()).toMatchObject({ type: 'saml' });
    expect(await source.remove(record)).toEqual({ ok: null });
    expect(audits.map((a) => a.action)).toEqual([
      'setTenantIdentityProvider',
      'setTenantIdentityProviderEnabled',
      'setTenantIdentityProvider',
      'removeTenantIdentityProvider',
    ]);
    expect(audits[0]?.after).toMatchObject({ url: OIDC.url, clientId: 'c' });
    expect(JSON.stringify(audits)).not.toContain('s3cret');
  });

  it('WP-810 Q-1067c set, enable and remove each take the provider-list lock first', async () => {
    const { source, record, executed } = sourceOf();
    const locks = () => executed.filter((q) => q.includes('pg_advisory_xact_lock')).length;
    for (const [step, change] of [
      ['set', () => source.set(OIDC, record)],
      ['setEnabled', () => source.setEnabled(true, record)],
      ['remove', () => source.remove(record)],
    ] as const) {
      executed.length = 0;
      await change();
      const work = executed.filter((q) => !q.includes('set_config('));
      expect(work[0], step).toContain('pg_advisory_xact_lock(hashtextextended(');
      expect(locks(), step).toBe(1);
    }
  });

  it('WP-809 AC3 claims are idempotent and limited', async () => {
    const { source, audits, record } = sourceOf();
    await source.set(SAML, record);
    await source.claimDomain('acme.example', record);
    await source.claimDomain('acme.example', record);
    expect(audits.filter((a) => a.action === 'claimEmailDomain')).toHaveLength(1);
    for (let i = 1; i < MAX_EMAIL_DOMAINS; i += 1)
      await source.claimDomain(`d${i}.example`, record);
    expect(codeOf(await source.claimDomain('one-more.example', record))).toBe('LIMIT_EXCEEDED');
  });

  it('WP-809 AC3 verification needs the TXT value; a verified claim skips DNS', async () => {
    const resolveTxt = vi.fn<TxtResolver>(async () => Promise.reject(new Error('ENOTFOUND')));
    const { source, record } = sourceOf({ resolveTxt });
    await source.set(SAML, record);
    expect(codeOf(await source.verifyDomain('acme.example', record))).toBe('NOT_FOUND');
    const claimed = await source.claimDomain('acme.example', record);
    const value = 'ok' in claimed ? claimed.ok?.domains[0]?.txtRecordValue : '';
    expect(codeOf(await source.verifyDomain('acme.example', record))).toBe('NOT_FOUND');
    resolveTxt.mockResolvedValue([[String(value)]]);
    expect(await source.verifyDomain('acme.example', record)).toMatchObject({
      ok: { domains: [{ verified: true }] },
    });
    expect(resolveTxt).toHaveBeenCalledWith('_spur-verify.acme.example');
    resolveTxt.mockClear();
    expect(await source.verifyDomain('acme.example', record)).toMatchObject({ ok: {} });
    expect(resolveTxt).not.toHaveBeenCalled();
    expect(await source.signInOptions('acme.example')).toBe('spur-x');
  });

  it.each([
    [
      'another tenant verified it first',
      new Error('dup', { cause: Object.assign(new Error('pg'), { code: '23505' }) }),
      'CONFLICT',
    ],
    ['the claim went away meanwhile', undefined, 'NOT_FOUND'],
  ])('WP-809 AC3 verification answers a UserError when %s', async (_, verifyError, code) => {
    const repo = fakeRepo(verifyError === undefined ? { lostClaim: true } : { verifyError });
    const resolveTxt: TxtResolver = async () => [[`spur-verify=${token}`]];
    let token = '';
    const { source, record } = sourceOf({ repo, resolveTxt });
    await source.set(SAML, record);
    await source.claimDomain('acme.example', record);
    token = (await repo.domains(undefined as never))[0]?.txtToken ?? '';
    expect(codeOf(await source.verifyDomain('acme.example', record))).toBe(code);
  });

  it('WP-810 AC6 the local stub verifies .test domains without DNS; nothing else, and never under aws', async () => {
    const resolveTxt = vi.fn<TxtResolver>(async () => []);
    const local = sourceOf({ resolveTxt, stubTestDomains: true });
    await local.source.set(SAML, local.record);
    for (const domain of ['sso.test', 'acme.example']) {
      await local.source.claimDomain(domain, local.record);
    }
    expect(await local.source.verifyDomain('sso.test', local.record)).toMatchObject({
      ok: { domains: [{ domain: 'sso.test', verified: true }, { verified: false }] },
    });
    expect(codeOf(await local.source.verifyDomain('acme.example', local.record))).toBe('NOT_FOUND');
    expect(resolveTxt.mock.calls).toEqual([['_spur-verify.acme.example']]);
    const real = sourceOf({ resolveTxt });
    await real.source.set(SAML, real.record);
    await real.source.claimDomain('sso.test', real.record);
    expect(codeOf(await real.source.verifyDomain('sso.test', real.record))).toBe('NOT_FOUND');
  });

  it('WP-809 AC3 any other failure while verifying throws', async () => {
    const repo = fakeRepo({ verifyError: new Error('connection lost') });
    const { source, record } = sourceOf({ repo, resolveTxt: async () => [] });
    await source.set(SAML, record);
    await source.claimDomain('acme.example', record);
    const [row] = await repo.domains(undefined as never);
    const withValue = sourceOf({
      repo,
      resolveTxt: async () => [[`spur-verify=${row?.txtToken}`]],
    });
    await expect(withValue.source.verifyDomain('acme.example', record)).rejects.toThrow(
      'connection lost',
    );
  });

  it('WP-809 deliverable 3 the system resolver gives up after its timeout', async () => {
    await expect(systemTxtResolver(1)('_spur-verify.example.invalid')).rejects.toBeDefined();
  });
});
