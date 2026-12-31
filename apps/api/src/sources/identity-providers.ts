import { Resolver } from 'node:dns/promises';
import {
  type Database,
  type EmailDomainRow,
  type IdentityProviderRow,
  type IdentityProvidersRepository,
  type TenantTx,
  withTenant,
} from '@spur/db';
import { isSpurError, SpurError } from '@spur/domain';
import {
  DOMAIN_LIMIT_MESSAGE,
  DOMAIN_NOT_CLAIMED_MESSAGE,
  DOMAIN_TAKEN_MESSAGE,
  DOMAIN_TXT_MISSING_MESSAGE,
  emailDomainAudit,
  emailDomainRec,
  forbidden,
  type IdentityProvidersSource,
  identityProviderAudit,
  identityProviderName,
  MAX_EMAIL_DOMAINS,
  newTxtToken,
  OIDC_SCOPES,
  PROVIDER_MISSING_MESSAGE,
  PROVIDERS_NOT_CONFIGURED,
  type TenantIdentityProviderRec,
  txtRecordName,
  txtRecordValue,
  type UserErrorShape,
} from '@spur/graphql';
import type { Clock, IdentityProviderAdmin } from '@spur/ports';
import { sql } from 'drizzle-orm';
import { isUniqueViolation } from './config-shared.ts';

/** The TXT records at a name, each as its character strings; rejects when there are none. */
export type TxtResolver = (name: string) => Promise<string[][]>;

/** CR-091 deliverable 3: the system resolver answers within five seconds or not at all. */
export const TXT_TIMEOUT_MS = 5_000;

/** TXT lookups through the system resolver, one try, cancelled after `timeoutMs`. */
export function systemTxtResolver(timeoutMs = TXT_TIMEOUT_MS): TxtResolver {
  return async (name) => {
    const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        resolver.resolveTxt(name),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            resolver.cancel();
            reject(new SpurError('INTERNAL', 'TXT lookup timed out'));
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface IdentityProvidersDeps {
  db: Database;
  repo: IdentityProvidersRepository;
  /** The identity service (CR-091 section 1); null where the deployment has none configured. */
  admin: IdentityProviderAdmin | null;
  resolveTxt: TxtResolver;
  clock: Clock;
  /**
   * WP-810 AC6: runtimes `local` and `memory` only. A claim of a `.test` domain (RFC 6761, never
   * a real one) counts as published, so the local stack verifies without DNS.
   */
  stubTestDomains?: boolean;
}

/**
 * WP-810, Q-1067c (WP-809 review note 1): the console app client's provider list is shared by
 * every tenant, and the service updates it by read-modify-write. Every change that may touch it
 * takes this deployment-wide transaction lock first, so two tenants' changes run one after the
 * other and neither drops the other's provider while both rows say enabled.
 */
export const PROVIDER_LIST_LOCK = 'spur:identity-provider-list';
/** Takes {@link PROVIDER_LIST_LOCK} to the end of the transaction; the reconcile takes it too. */
export const lockProviderList = (tx: Pick<TenantTx, 'execute'>) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${PROVIDER_LIST_LOCK}, 0))`);

/** Rolls the transaction back and answers user errors; it never leaves this module. */
class Refusal extends SpurError {
  readonly result: { errors: UserErrorShape[] };
  constructor(field: string[], code: string, message: string) {
    super('CONFLICT', 'Identity provider change refused');
    this.result = { errors: [{ field, code, message }] };
  }
}

const missing = () => new Refusal(['provider'], 'NOT_FOUND', PROVIDER_MISSING_MESSAGE);

const toRec = (p: IdentityProviderRow, domains: EmailDomainRow[]): TenantIdentityProviderRec => ({
  type: p.type,
  enabled: p.enabled,
  domains: domains.map((d) =>
    emailDomainRec({ domain: d.domain, txtToken: d.txtToken, verified: d.verifiedAt !== null }),
  ),
});

/**
 * The tenant's identity provider over Postgres and the IdentityProviderAdmin port (WP-809, CR-091,
 * REQ-SEC-016). Each change runs in a `withTenant` transaction with its audit row; the port is
 * called inside it, so a refused provider leaves no row. The client secret goes to the port only.
 */
export function databaseIdentityProvidersSource(
  deps: IdentityProvidersDeps,
  tenantId: string | null,
): IdentityProvidersSource {
  const { db, repo, clock } = deps;
  const tenant = () => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
  const admin = () => {
    if (deps.admin === null)
      throw new Refusal(['provider'], 'CONFIG_INVALID', PROVIDERS_NOT_CONFIGURED);
    return deps.admin;
  };
  const refusable = async <T>(fn: (tx: TenantTx) => Promise<T>) => {
    try {
      return await withTenant(db, tenant(), fn);
    } catch (error) {
      if (error instanceof Refusal) return error.result;
      throw error;
    }
  };
  const current = async (tx: TenantTx) => {
    const provider = await repo.lockProvider(tx);
    if (provider === null) throw missing();
    return provider;
  };
  const recOf = async (tx: TenantTx, p: IdentityProviderRow) => toRec(p, await repo.domains(tx));

  return {
    get: async () =>
      withTenant(db, tenant(), async (tx) => {
        const p = await repo.provider(tx);
        return p === null ? null : recOf(tx, p);
      }),
    set: (input, record) =>
      refusable(async (tx) => {
        await lockProviderList(tx);
        const before = await repo.lockProvider(tx);
        const beforeRec = before === null ? null : await recOf(tx, before);
        const name = identityProviderName(tenant());
        try {
          await admin().upsert({
            name,
            type: input.type,
            details:
              input.type === 'saml'
                ? { metadataUrl: input.url }
                : {
                    issuer: input.url,
                    clientId: input.clientId ?? '',
                    clientSecret: input.clientSecret ?? '',
                    scopes: OIDC_SCOPES,
                  },
          });
        } catch (error) {
          // The service fetched the metadata or discovery document and refused it.
          if (isSpurError(error) && error.code === 'CONFIG_INVALID') {
            throw new Refusal(
              ['input', 'url'],
              'CONFIG_INVALID',
              'The identity provider service refused this provider',
            );
          }
          throw error;
        }
        const after = await repo.upsertProvider(tx, {
          tenantId: tenant(),
          name,
          type: input.type,
          now: clock.now(),
        });
        const rec = await recOf(tx, after);
        const audit = identityProviderAudit('setTenantIdentityProvider', tenant(), beforeRec, rec, {
          url: input.url,
          ...(input.clientId === null ? {} : { clientId: input.clientId }),
        });
        await record(audit, tx);
        return { ok: rec };
      }),
    setEnabled: (enabled, record) =>
      refusable(async (tx) => {
        await lockProviderList(tx);
        const before = await current(tx);
        await admin().setEnabled(before.name, enabled);
        const after = (await repo.setEnabled(tx, enabled, clock.now())) ?? before;
        const [b, a] = [await recOf(tx, before), await recOf(tx, after)];
        await record(identityProviderAudit('setTenantIdentityProviderEnabled', tenant(), b, a), tx);
        return { ok: a };
      }),
    remove: (record) =>
      refusable(async (tx) => {
        await lockProviderList(tx);
        const before = await current(tx);
        const beforeRec = await recOf(tx, before);
        await admin().remove(before.name);
        await repo.deleteProvider(tx);
        await record(
          identityProviderAudit('removeTenantIdentityProvider', tenant(), beforeRec, null),
          tx,
        );
        return { ok: null };
      }),
    claimDomain: (domain, record) =>
      refusable(async (tx) => {
        const provider = await current(tx);
        const domains = await repo.domains(tx);
        if (!domains.some((d) => d.domain === domain)) {
          if (domains.length >= MAX_EMAIL_DOMAINS) {
            throw new Refusal(['domain'], 'LIMIT_EXCEEDED', DOMAIN_LIMIT_MESSAGE);
          }
          const now = clock.now();
          await repo.claimDomain(tx, { tenantId: tenant(), domain, txtToken: newTxtToken(), now });
          await record(emailDomainAudit('claimEmailDomain', tenant(), domain), tx);
        }
        return { ok: await recOf(tx, provider) };
      }),
    async verifyDomain(domain, record) {
      // The lookup runs between two transactions, so no row is locked while DNS answers.
      const claim = await refusable(async (tx) => {
        await current(tx);
        const found = (await repo.domains(tx)).find((d) => d.domain === domain);
        if (found === undefined) {
          throw new Refusal(['domain'], 'NOT_FOUND', DOMAIN_NOT_CLAIMED_MESSAGE);
        }
        return { found };
      });
      if ('errors' in claim) return claim;
      const stubbed = deps.stubTestDomains === true && domain.endsWith('.test');
      if (claim.found.verifiedAt === null && !stubbed) {
        const expected = txtRecordValue(claim.found.txtToken);
        const records = await deps.resolveTxt(txtRecordName(domain)).catch(() => []);
        if (!records.some((chunks) => chunks.join('') === expected)) {
          return {
            errors: [{ field: ['domain'], code: 'NOT_FOUND', message: DOMAIN_TXT_MISSING_MESSAGE }],
          };
        }
      }
      try {
        return await refusable(async (tx) => {
          const provider = await current(tx);
          if (claim.found.verifiedAt === null) {
            const done = await repo.markVerified(tx, domain, clock.now());
            if (done === null)
              throw new Refusal(['domain'], 'NOT_FOUND', DOMAIN_NOT_CLAIMED_MESSAGE);
            await record(emailDomainAudit('verifyEmailDomain', tenant(), domain), tx);
          }
          return { ok: await recOf(tx, provider) };
        });
      } catch (error) {
        // Another tenant's verified row holds the partial unique index (CR-091 section 3).
        if (isUniqueViolation(error)) {
          return {
            errors: [{ field: ['domain'], code: 'CONFLICT', message: DOMAIN_TAKEN_MESSAGE }],
          };
        }
        throw error;
      }
    },
    signInOptions: (domain) => repo.providerForDomain(domain),
  };
}
