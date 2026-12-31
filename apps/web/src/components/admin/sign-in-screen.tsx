'use client';
import { Button, Input, RoleGate } from '@spur/ui';
import { type FormEvent, useId, useState } from 'react';
import type { TenantIdentityProviderQuery } from '../../gql/graphql';
import {
  ClaimEmailDomainMutation,
  SetTenantIdentityProviderEnabledMutation,
  SetTenantIdentityProviderMutation,
  VerifyEmailDomainMutation,
} from '../../lib/sign-in';
import { useConfigClient } from '../config/use-config-client';
import { selectClass } from './users-screen';

type Provider = NonNullable<TenantIdentityProviderQuery['tenantIdentityProvider']>;
type Errors = readonly { message: string }[];

/** Sends one change and refreshes the page on success; refusals come back as messages. */
function useChange() {
  const { send, done } = useConfigClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (change: () => Promise<Errors>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const errors = await change();
      if (errors.length > 0) {
        setError(errors.map((e) => e.message).join('; '));
        return false;
      }
      done();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The change failed');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { send, run, error, busy };
}

const Alert = ({ error }: { error: string | null }) =>
  error === null ? null : (
    <p role="alert" className="text-sm text-danger">
      {error}
    </p>
  );

/** The provider form. The client secret is write-only: never filled in, cleared after a save. */
function ProviderForm({ provider }: { provider: Provider | null }) {
  const id = useId();
  const { send, run, error, busy } = useChange();
  const [type, setType] = useState<'SAML' | 'OIDC'>(provider?.type ?? 'SAML');
  const [secret, setSecret] = useState('');
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const input =
      type === 'OIDC'
        ? { type, url: text('url'), clientId: text('clientId'), clientSecret: secret }
        : { type, url: text('url') };
    const saved = await run(async () => {
      const { setTenantIdentityProvider: r } = await send(SetTenantIdentityProviderMutation, {
        input,
      });
      return r.errors;
    });
    if (saved) setSecret('');
  };
  return (
    <form aria-labelledby={`${id}-title`} onSubmit={submit} className="flex flex-col gap-2">
      <h2 id={`${id}-title`} className="text-lg font-semibold">
        Identity provider
      </h2>
      <p className="text-sm text-fg-muted">
        {provider === null
          ? 'No provider yet. Users sign in with the platform sign-in.'
          : `A ${provider.type} provider is set up and ${provider.enabled ? 'on' : 'off'}. Saving replaces it.`}
      </p>
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor={`${id}-type`}>Type</label>
        <select
          id={`${id}-type`}
          value={type}
          onChange={(e) => setType(e.target.value === 'OIDC' ? 'OIDC' : 'SAML')}
          className={selectClass}
        >
          <option value="SAML">SAML</option>
          <option value="OIDC">OIDC</option>
        </select>
      </div>
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor={`${id}-url`}>{type === 'OIDC' ? 'Issuer URL' : 'Metadata URL'}</label>
        <Input id={`${id}-url`} name="url" type="url" autoComplete="off" />
      </div>
      {type === 'OIDC' && (
        <>
          <div className="flex flex-col gap-1 text-sm">
            <label htmlFor={`${id}-client`}>Client ID</label>
            <Input id={`${id}-client`} name="clientId" autoComplete="off" />
          </div>
          <div className="flex flex-col gap-1 text-sm">
            <label htmlFor={`${id}-secret`}>Client secret</label>
            <Input
              id={`${id}-secret`}
              type="password"
              autoComplete="new-password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              aria-describedby={`${id}-secret-note`}
            />
            <p id={`${id}-secret-note`} className="text-fg-muted">
              Sent to the identity service only. Spur never stores or shows it.
            </p>
          </div>
        </>
      )}
      <div>
        <Button type="submit" disabled={busy}>
          Save provider
        </Button>
      </div>
      <Alert error={error} />
    </form>
  );
}

/** Turns the provider on or off for sign-in. */
function EnableProvider({ provider }: { provider: Provider }) {
  const { send, run, error, busy } = useChange();
  const toggle = () =>
    run(async () => {
      const { setTenantIdentityProviderEnabled: r } = await send(
        SetTenantIdentityProviderEnabledMutation,
        { enabled: !provider.enabled },
      );
      return r.errors;
    });
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm">
        Sign-in sends users of verified domains to this provider only while it is on.
      </p>
      <div>
        <Button variant="secondary" onClick={toggle} disabled={busy}>
          {provider.enabled ? 'Turn off' : 'Turn on'}
        </Button>
      </div>
      <Alert error={error} />
    </div>
  );
}

/** The claimed domains with the TXT record each needs, a verify action and the claim form. */
function Domains({ provider }: { provider: Provider }) {
  const id = useId();
  const { send, run, error, busy } = useChange();
  const verify = (domain: string) =>
    run(async () => (await send(VerifyEmailDomainMutation, { domain })).verifyEmailDomain.errors);
  const claim = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const domain = String(new FormData(form).get('domain') ?? '').trim();
    const ok = await run(
      async () => (await send(ClaimEmailDomainMutation, { domain })).claimEmailDomain.errors,
    );
    if (ok) form.reset();
  };
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-2">
      <h2 id={`${id}-title`} className="text-lg font-semibold">
        Email domains
      </h2>
      <p className="text-sm text-fg-muted">
        Publish each TXT record in your DNS, then verify. A domain verified by another tenant cannot
        be verified here.
      </p>
      <table aria-label="Email domains" className="text-sm">
        <thead>
          <tr className="text-left">
            <th scope="col">Domain</th>
            <th scope="col">Status</th>
            <th scope="col">TXT record name</th>
            <th scope="col">TXT record value</th>
            <th scope="col">
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {provider.domains.map((d) => (
            <tr key={d.domain}>
              <th scope="row" className="text-left font-normal">
                {d.domain}
              </th>
              <td>{d.verified ? 'Verified' : 'Not verified'}</td>
              <td>
                <code>{d.txtRecordName}</code>
              </td>
              <td>
                <code className="break-all">{d.txtRecordValue}</code>
              </td>
              <td>
                {!d.verified && (
                  <Button
                    variant="secondary"
                    onClick={() => verify(d.domain)}
                    disabled={busy}
                    aria-label={`Verify ${d.domain}`}
                  >
                    Verify
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form aria-labelledby={`${id}-claim`} onSubmit={claim} className="flex items-end gap-2">
        <h3 id={`${id}-claim`} className="sr-only">
          Add a domain
        </h3>
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-domain`}>Domain</label>
          <Input id={`${id}-domain`} name="domain" autoComplete="off" />
        </div>
        <Button type="submit" disabled={busy}>
          Add domain
        </Button>
      </form>
      <Alert error={error} />
    </section>
  );
}

/**
 * `/admin/sign-in` (section 14 Sign-in, WP-810 deliverable 5, REQ-SEC-016): the tenant's own
 * provider, its email domains and whether sign-in offers it. Admin only.
 */
export function SignInScreen({
  provider,
  mfaRequired,
}: {
  provider: Provider | null;
  mfaRequired: boolean;
}) {
  return (
    <RoleGate capability="manageUsers">
      <div className="mt-4 flex max-w-3xl flex-col gap-6">
        {mfaRequired && (
          // Q-967, Q-949: federated MFA is a later follow-up.
          <p role="note" className="rounded border border-border bg-muted p-2 text-sm">
            This tenant requires multi-factor sign-in. Sign-ins through your identity provider do
            not count as multi-factor sign-in yet, so its users are refused until that changes or
            the requirement is turned off.
          </p>
        )}
        <ProviderForm provider={provider} />
        {provider !== null && (
          <>
            <EnableProvider provider={provider} />
            <Domains provider={provider} />
          </>
        )}
      </div>
    </RoleGate>
  );
}
