import type { Logger } from '@spur/adapters-local';
import { describeIdentityProviderAdmin, expectSpurError, OIDC_DETAILS } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { CognitoIdentityProviderAdmin } from '../src/index.ts';

// A hand-written fake of the Cognito API calls the adapter makes (as for SES, Q-697).

const awsError = (name: string) =>
  Object.assign(new Error(`${name} message that may echo input`), {
    name,
    $metadata: { httpStatusCode: 400 },
  });

interface FakeProvider {
  ProviderType: string;
  ProviderDetails: Record<string, string>;
  AttributeMapping: Record<string, string>;
}

function fakeCognito() {
  const providers = new Map<string, FakeProvider>();
  const client: Record<string, unknown> = {
    ClientName: 'spur-test-console',
    CallbackURLs: ['https://console.example.com/auth/callback'],
    AllowedOAuthFlows: ['code'],
    AllowedOAuthScopes: ['openid', 'email', 'profile'],
    AllowedOAuthFlowsUserPoolClient: true,
    ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'],
    AccessTokenValidity: 60,
    SupportedIdentityProviders: ['COGNITO'],
    ClientSecret: 'never-copied',
  };
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const refuse = new Set<string>();
  const send = async (command: object) => {
    const name = command.constructor.name.replace(/Command$/, '');
    const input = (command as { input: Record<string, unknown> }).input;
    calls.push({ name, input });
    if (refuse.has(name)) throw awsError('InvalidParameterException');
    const providerName = input.ProviderName as string;
    switch (name) {
      case 'DescribeIdentityProvider': {
        const p = providers.get(providerName);
        if (p === undefined) throw awsError('ResourceNotFoundException');
        return { IdentityProvider: { ProviderName: providerName, ...p } };
      }
      case 'CreateIdentityProvider':
        if (providers.has(providerName)) throw awsError('DuplicateProviderException');
        providers.set(providerName, {
          ProviderType: input.ProviderType as string,
          ProviderDetails: input.ProviderDetails as Record<string, string>,
          AttributeMapping: input.AttributeMapping as Record<string, string>,
        });
        return {};
      case 'UpdateIdentityProvider': {
        const p = providers.get(providerName);
        if (p === undefined) throw awsError('ResourceNotFoundException');
        p.ProviderDetails = input.ProviderDetails as Record<string, string>;
        return {};
      }
      case 'DeleteIdentityProvider':
        if (!providers.delete(providerName)) throw awsError('ResourceNotFoundException');
        return {};
      case 'DescribeUserPoolClient':
        return { UserPoolClient: { ...client, UserPoolId: 'pool', ClientId: 'console' } };
      case 'UpdateUserPoolClient': {
        const offered = input.SupportedIdentityProviders as string[];
        if (offered.some((p) => p !== 'COGNITO' && !providers.has(p))) {
          throw awsError('InvalidParameterException');
        }
        for (const key of Object.keys(client)) if (key !== 'ClientSecret') delete client[key];
        const { UserPoolId: _pool, ClientId: _client, ...rest } = input;
        Object.assign(client, rest);
        return {};
      }
      default:
        throw new Error(`unexpected ${name}`);
    }
  };
  return { providers, client, calls, refuse, send };
}

const READ_BACK: Record<string, string> = {
  MetadataURL: 'metadataUrl',
  oidc_issuer: 'issuer',
  client_id: 'clientId',
  authorize_scopes: 'scopes',
};

function harnessOf(fake: ReturnType<typeof fakeCognito>, logger?: Logger) {
  const admin = new CognitoIdentityProviderAdmin({
    userPoolId: 'pool',
    clientId: 'console',
    client: { send: fake.send },
    ...(logger === undefined ? {} : { logger }),
  });
  return {
    admin,
    state: async () => ({
      providers: Object.fromEntries(
        [...fake.providers].map(([name, p]) => [
          name,
          {
            type: p.ProviderType.toLowerCase() as 'saml' | 'oidc',
            details: Object.fromEntries(
              Object.entries(p.ProviderDetails).flatMap(([k, v]) =>
                READ_BACK[k] === undefined ? [] : [[READ_BACK[k], v]],
              ),
            ),
          },
        ]),
      ),
      enabled: (fake.client.SupportedIdentityProviders as string[])
        .filter((p) => p !== 'COGNITO')
        .sort(),
    }),
  };
}

describeIdentityProviderAdmin('Cognito adapter with a mocked client', async () =>
  harnessOf(fakeCognito()),
);

describe('CognitoIdentityProviderAdmin (WP-809)', () => {
  it('WP-809 AC6 REQ-SEC-016 maps OIDC details and the CR-039 attribute mapping', async () => {
    const fake = fakeCognito();
    await harnessOf(fake).admin.upsert({ name: 'spur-a1', type: 'oidc', details: OIDC_DETAILS });
    expect(fake.providers.get('spur-a1')).toEqual({
      ProviderType: 'OIDC',
      ProviderDetails: {
        oidc_issuer: OIDC_DETAILS.issuer,
        client_id: OIDC_DETAILS.clientId,
        client_secret: OIDC_DETAILS.clientSecret,
        authorize_scopes: OIDC_DETAILS.scopes,
        attributes_request_method: 'GET',
      },
      AttributeMapping: { email: 'email', email_verified: 'email_verified' },
    });
  });

  it('WP-809 AC6 setEnabled keeps every other app client setting', async () => {
    const fake = fakeCognito();
    const before = { ...fake.client };
    const { admin } = harnessOf(fake);
    await admin.upsert({ name: 'spur-a1', type: 'oidc', details: OIDC_DETAILS });
    await admin.setEnabled('spur-a1', true);
    const { SupportedIdentityProviders, ...rest } = fake.client;
    const { SupportedIdentityProviders: _before, ...restBefore } = before;
    expect(rest).toEqual(restBefore);
    expect(SupportedIdentityProviders).toEqual(['COGNITO', 'spur-a1']);
    const update = fake.calls.find((c) => c.name === 'UpdateUserPoolClient');
    expect(update?.input).not.toHaveProperty('ClientSecret');
  });

  it('WP-809 AC6 a type change replaces the provider and offers it again', async () => {
    const fake = fakeCognito();
    const { admin } = harnessOf(fake);
    await admin.upsert({ name: 'spur-a1', type: 'oidc', details: OIDC_DETAILS });
    await admin.setEnabled('spur-a1', true);
    await admin.upsert({
      name: 'spur-a1',
      type: 'saml',
      details: { metadataUrl: 'https://idp.example.com/m' },
    });
    expect(fake.providers.get('spur-a1')?.ProviderType).toBe('SAML');
    expect(fake.client.SupportedIdentityProviders).toEqual(['COGNITO', 'spur-a1']);
  });

  it('WP-809 AC1 REQ-SEC-003 a refused provider is CONFIG_INVALID and no line holds the secret', async () => {
    const fake = fakeCognito();
    const lines: string[] = [];
    const log = (message: string, data?: Record<string, unknown>) =>
      lines.push(JSON.stringify({ message, ...data }));
    const { admin } = harnessOf(fake, { info: log, warn: log, error: log });
    fake.refuse.add('CreateIdentityProvider');
    const error: unknown = await admin
      .upsert({ name: 'spur-a1', type: 'oidc', details: OIDC_DETAILS })
      .catch((e: unknown) => e);
    await expectSpurError(Promise.reject(error), 'CONFIG_INVALID');
    expect(lines).toHaveLength(1);
    expect(JSON.stringify([lines, error, (error as { details?: unknown }).details])).not.toContain(
      OIDC_DETAILS.clientSecret,
    );
  });
});

describe('the WP-810b reconcile through the Cognito adapter', () => {
  const ROWS = [
    { name: 'spur-a', enabled: true },
    { name: 'spur-b', enabled: false },
    { name: 'spur-c', enabled: true },
  ];
  /** What `reconcileTenantProviders` does with the rows: `setEnabled` per row, in name order. */
  const reconcile = async (admin: CognitoIdentityProviderAdmin) => {
    for (const row of ROWS) await admin.setEnabled(row.name, row.enabled);
  };
  const saml = { metadataUrl: 'https://idp.example/m' };

  async function deployed() {
    const fake = fakeCognito();
    const { admin } = harnessOf(fake);
    // A platform provider the auth stack's template names.
    fake.providers.set('Google', {
      ProviderType: 'Google',
      ProviderDetails: {},
      AttributeMapping: {},
    });
    for (const { name, enabled } of ROWS) {
      await admin.upsert({ name, type: 'saml', details: saml });
      await admin.setEnabled(name, enabled);
    }
    // An auth-stack deploy: CloudFormation writes the template's list onto the client.
    fake.client.SupportedIdentityProviders = ['COGNITO', 'Google'];
    fake.calls.length = 0;
    return { fake, admin };
  }

  it('WP-810b AC1 REQ-SEC-016 a reset list gets the enabled providers back, keeps the platform ones, and every other field is sent unchanged', async () => {
    const { fake, admin } = await deployed();
    const before = { ...fake.client };
    await reconcile(admin);
    expect(fake.client.SupportedIdentityProviders).toEqual([
      'COGNITO',
      'Google',
      'spur-a',
      'spur-c',
    ]);
    const updates = fake.calls.filter((c) => c.name === 'UpdateUserPoolClient');
    expect(updates).toHaveLength(2);
    const { ClientSecret: _secret, SupportedIdentityProviders: _list, ...fields } = before;
    for (const { input } of updates) {
      expect(input).toEqual({
        ...fields,
        UserPoolId: 'pool',
        ClientId: 'console',
        SupportedIdentityProviders: expect.any(Array),
      });
    }
    expect(fake.calls.map((c) => c.name)).not.toContain('CreateIdentityProvider');
    expect(fake.calls.map((c) => c.name)).not.toContain('DeleteIdentityProvider');
  });

  it('WP-810b AC2 a second reconcile with nothing changed makes no UpdateUserPoolClient call', async () => {
    const { fake, admin } = await deployed();
    await reconcile(admin);
    const once = [...(fake.client.SupportedIdentityProviders as string[])];
    fake.calls.length = 0;
    await reconcile(admin);
    expect(fake.calls.filter((c) => c.name === 'UpdateUserPoolClient')).toEqual([]);
    expect(fake.client.SupportedIdentityProviders).toEqual(once);
  });

  it('WP-810b AC4 SPEC-Q-1084 a disabled provider left on the client is taken off', async () => {
    const { fake, admin } = await deployed();
    fake.client.SupportedIdentityProviders = ['COGNITO', 'Google', 'spur-b'];
    await reconcile(admin);
    expect(fake.client.SupportedIdentityProviders).toEqual([
      'COGNITO',
      'Google',
      'spur-a',
      'spur-c',
    ]);
  });
});
