import { COGNITO_IDP_CLAIM } from '@spur/adapters-local';
import { describe, expect, it } from 'vitest';
import {
  AMR_CLAIM,
  createPreTokenMfaHandler,
  IDP_CLAIM,
  IdentitiesUnreadable,
  type MfaLookup,
  providerOf,
} from '../src/pre-token-mfa.ts';

// WP-810 AC5, CR-091 section 2: the pre-token trigger copies the provider name from the user's
// `identities` attribute, and from nothing else, into the access token.

const TENANT_IDP = 'spur-aaaaaaaaaaaaaaaaaaaaaaaaab';
const noTotp: MfaLookup = { usesTotp: async () => false };
const withTotp: MfaLookup = { usesTotp: async () => true };

function event(
  attributes: Record<string, string>,
  triggerSource = 'TokenGeneration_HostedAuth',
  claims: Record<string, unknown> | null = null,
) {
  return {
    version: '2',
    triggerSource,
    userPoolId: 'us-east-1_EXAMPLE',
    userName: `${TENANT_IDP}_ada`,
    request: { userAttributes: { sub: 'u-1', email: 'ada@acme.example', ...attributes } },
    response: {
      claimsAndScopeOverrideDetails:
        claims === null ? null : { accessTokenGeneration: { claimsToAddOrOverride: claims } },
    },
  };
}

const identities = (...names: string[]) =>
  JSON.stringify(
    names.map((providerName) => ({ userId: 'x', providerName, providerType: 'OIDC' })),
  );
const claimsOf = (out: ReturnType<typeof event>) =>
  out.response.claimsAndScopeOverrideDetails?.accessTokenGeneration.claimsToAddOrOverride;

describe('WP-810 AC5 provider claim in the pre-token trigger', () => {
  it('WP-810 AC5 writes the claim the OIDC verifier reads', () => {
    expect(IDP_CLAIM).toBe(COGNITO_IDP_CLAIM);
  });

  it.each([
    'TokenGeneration_HostedAuth',
    'TokenGeneration_RefreshTokens',
    'TokenGeneration_Authentication',
  ])('WP-810 AC5 REQ-SEC-016 names the tenant provider on every token (%s)', async (source) => {
    const attributes = {
      'cognito:user_status': 'EXTERNAL_PROVIDER',
      identities: identities(TENANT_IDP),
    };
    const out = await createPreTokenMfaHandler({ lookup: withTotp })(event(attributes, source));
    // A federated sign-in never states MFA (Q-949), but it is always bound.
    expect(claimsOf(out)).toEqual({ [IDP_CLAIM]: TENANT_IDP });
  });

  it('WP-810 AC3 a platform user gets no provider claim; MFA still works', async () => {
    const out = await createPreTokenMfaHandler({ lookup: withTotp })(event({}));
    expect(claimsOf(out)).toEqual({ [AMR_CLAIM]: ['mfa'] });
    const none = await createPreTokenMfaHandler({ lookup: noTotp })(event({ identities: '[]' }));
    expect(none).toEqual(event({ identities: '[]' }));
  });

  it('WP-810 AC3 a platform provider is named as it is', () => {
    expect(providerOf({ identities: identities('ExampleIdP') })).toBe('ExampleIdP');
    expect(providerOf({ identities: identities('Okta', 'Google') })).toBe('Google');
  });

  it('WP-810 AC5 the name comes only from identities: other attributes and earlier claims are ignored', async () => {
    const forged = event(
      { 'custom:spur_idp': TENANT_IDP, spur_idp: TENANT_IDP, 'cognito:username': TENANT_IDP },
      'TokenGeneration_HostedAuth',
      { [IDP_CLAIM]: TENANT_IDP, keep: 'x' },
    );
    const out = await createPreTokenMfaHandler({ lookup: noTotp })(forged);
    expect(claimsOf(out)).toEqual({ keep: 'x' });
    const other = event({ identities: identities('spur-bbbbbbbbbbbbbbbbbbbbbbbbbb') }, 'x', {
      [IDP_CLAIM]: TENANT_IDP,
    });
    expect(claimsOf(await createPreTokenMfaHandler({ lookup: noTotp })(other))).toEqual({
      [IDP_CLAIM]: 'spur-bbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
  });

  it.each([
    ['not JSON', '{oops'],
    ['not a list', '{"providerName":"x"}'],
    ['no provider name', '[{"userId":"x"}]'],
    ['a tenant provider beside another', identities(TENANT_IDP, 'ExampleIdP')],
  ])(
    'WP-810 AC1 fails the sign-in when identities cannot be read (%s); logs no user',
    async (_, raw) => {
      const lines: string[] = [];
      const logger = { info: () => {}, error: () => {}, warn: (m: string) => void lines.push(m) };
      const handler = createPreTokenMfaHandler({ lookup: noTotp, logger });
      await expect(handler(event({ identities: raw }))).rejects.toBeInstanceOf(
        IdentitiesUnreadable,
      );
      expect(lines).toEqual(['pre_token.identities_unreadable']);
    },
  );
});
