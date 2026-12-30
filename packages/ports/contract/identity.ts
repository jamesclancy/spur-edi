import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IdentityProviderAdmin } from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

/** A provider as the identity service holds it, in the port's terms. */
export interface IdentityProviderState {
  type: 'saml' | 'oidc';
  details: Record<string, string>;
}

export interface IdentityProviderAdminHarness {
  admin: IdentityProviderAdmin;
  /**
   * The providers the service holds, by name, and the names the console's app client offers.
   * The client secret is left out of `details`: the service keeps it, nobody reads it back.
   */
  state(): Promise<{ providers: Record<string, IdentityProviderState>; enabled: string[] }>;
}

/**
 * The `details` keys every adapter understands (CR-091 section 1): SAML `metadataUrl`; OIDC
 * `issuer`, `clientId`, `clientSecret` and `scopes` (space-separated).
 */
export const SAML_DETAILS = { metadataUrl: 'https://idp.example.com/saml/metadata' };
export const OIDC_DETAILS = {
  issuer: 'https://login.example.com',
  clientId: 'spur-console',
  clientSecret: 'contract-secret',
  scopes: 'openid email profile',
};
const { clientSecret: _secret, ...OIDC_READ_BACK } = OIDC_DETAILS;

/** REQ-ARC-003 shared IdentityProviderAdmin suite (REQ-SEC-016, CR-091). */
export function describeIdentityProviderAdmin(
  name: string,
  makeAdapter: AdapterFactory<IdentityProviderAdminHarness>,
  cleanup: AdapterCleanup<IdentityProviderAdminHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 IdentityProviderAdmin contract: ${name}`, () => {
    let h: IdentityProviderAdminHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-SEC-016 upsert creates a provider, then replaces it under the same name', async () => {
      await h.admin.upsert({ name: 'spur-a1', type: 'oidc', details: OIDC_DETAILS });
      expect((await h.state()).providers).toEqual({
        'spur-a1': { type: 'oidc', details: OIDC_READ_BACK },
      });
      await h.admin.upsert({ name: 'spur-a1', type: 'saml', details: SAML_DETAILS });
      expect((await h.state()).providers).toEqual({
        'spur-a1': { type: 'saml', details: SAML_DETAILS },
      });
    });

    it('REQ-SEC-016 setEnabled adds the provider to the app client and takes it off again', async () => {
      await h.admin.upsert({ name: 'spur-a1', type: 'saml', details: SAML_DETAILS });
      expect((await h.state()).enabled).toEqual([]);
      await h.admin.setEnabled('spur-a1', true);
      await h.admin.setEnabled('spur-a1', true);
      expect((await h.state()).enabled).toEqual(['spur-a1']);
      await h.admin.setEnabled('spur-a1', false);
      await h.admin.setEnabled('spur-a1', false);
      expect((await h.state()).enabled).toEqual([]);
    });

    it('REQ-SEC-016 enabling an unknown provider is NOT_FOUND', async () => {
      await expectSpurError(h.admin.setEnabled('spur-none', true), 'NOT_FOUND');
      expect((await h.state()).enabled).toEqual([]);
    });

    it('REQ-SEC-016 remove deletes the provider and its place on the client; unknown is a no-op', async () => {
      await h.admin.upsert({ name: 'spur-a1', type: 'oidc', details: OIDC_DETAILS });
      await h.admin.setEnabled('spur-a1', true);
      await h.admin.remove('spur-a1');
      await h.admin.remove('spur-a1');
      await h.admin.remove('spur-never');
      expect(await h.state()).toEqual({ providers: {}, enabled: [] });
    });

    it('REQ-CON-003 refuses a bad name or missing details with CONFIG_INVALID', async () => {
      await expectSpurError(
        h.admin.upsert({ name: 'bad name!', type: 'saml', details: SAML_DETAILS }),
        'CONFIG_INVALID',
      );
      await expectSpurError(
        h.admin.upsert({ name: 'spur-a1', type: 'oidc', details: { issuer: OIDC_DETAILS.issuer } }),
        'CONFIG_INVALID',
      );
      await expectSpurError(
        h.admin.upsert({ name: 'spur-a1', type: 'saml', details: {} }),
        'CONFIG_INVALID',
      );
      expect((await h.state()).providers).toEqual({});
    });
  });
}
