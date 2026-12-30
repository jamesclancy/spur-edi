import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT } from '../src/app.ts';
import {
  ENVIRONMENTS,
  type EnvironmentConfigInput,
  parseEnvironmentConfig,
} from '../src/config/index.ts';
import { CONSOLE_OAUTH_SCOPES, MCP_OAUTH_SCOPE } from '../src/stacks/auth-stack.ts';
import {
  DUMMY_ACCOUNTS,
  stubFunctionCode,
  stubTaskImage,
  stubWebCode,
  synthAuthStack,
  synthEnvironment,
  tempDir,
} from './synth.ts';

// WP-819 deliverables 5 and 6: the MCP resource server and app client of the user pool, apart from
// the console's, and the API told that the client's tokens are MCP requests (CR-094).

type Resource = { Type: string; Properties: Record<string, unknown> };
const resources = (template: Template, type: string): [string, Resource][] =>
  Object.entries(template.findResources(type) as Record<string, Resource>);

const CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:33418/callback'];

/** The committed test config with an MCP client. */
function withMcp(mcpClient: Record<string, unknown> = { callbackUrls: CALLBACKS }) {
  const input = structuredClone(ENVIRONMENTS.test) as EnvironmentConfigInput;
  // Unchecked here on purpose: parseEnvironmentConfig validates it, and some cases are invalid.
  (input.auth as Record<string, unknown>).mcpClient = mcpClient;
  return parseEnvironmentConfig({ ...input, account: DUMMY_ACCOUNTS.test });
}

const byName = (template: Template, name: string) => {
  const found = resources(template, 'AWS::Cognito::UserPoolClient').find(
    ([, c]) => c.Properties.ClientName === name,
  );
  if (found === undefined) throw new Error(`no client ${name}`);
  return found;
};

describe('WP-819 deliverable 6 the MCP app client', () => {
  it('WP-819 Q-956 no committed environment has an MCP client, resource server or MCP client id', () => {
    for (const env of ['test', 'prod'] as const) {
      const { templates } = synthEnvironment(env);
      expect(resources(templates.auth, 'AWS::Cognito::UserPoolClient')).toHaveLength(1);
      expect(resources(templates.auth, 'AWS::Cognito::UserPoolResourceServer')).toEqual([]);
      expect(JSON.stringify(templates.api.toJSON())).not.toContain('SPUR_MCP_CLIENT_IDS');
    }
  });

  it('WP-819 AC7 the MCP client is separate from the console client, public with the code grant (PKCE), and allows only the MCP scope', () => {
    const template = synthAuthStack(withMcp());
    const [, mcp] = byName(template, 'spur-test-mcp');
    const [serverRef, server] =
      resources(template, 'AWS::Cognito::UserPoolResourceServer')[0] ?? [];
    expect(mcp.Properties).toMatchObject({
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthFlows: ['code'],
      // `spur-mcp/tools`: the resource server's identifier (its Ref) and its one scope.
      AllowedOAuthScopes: [{ 'Fn::Join': ['', [{ Ref: serverRef }, '/tools']] }],
      CallbackURLs: CALLBACKS,
      ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'],
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
      SupportedIdentityProviders: ['COGNITO'],
      // Short access tokens, refreshed.
      AccessTokenValidity: 15,
      RefreshTokenValidity: 10_080,
    });
    // A public client: no secret, so the code grant needs PKCE (the MCP authorization spec).
    expect(mcp.Properties.GenerateSecret ?? false).toBe(false);
    expect(mcp.Properties.AllowedOAuthScopes).not.toContain('openid');
    const [poolRef] = resources(template, 'AWS::Cognito::UserPool')[0] ?? [];
    expect(server?.Properties).toMatchObject({
      Identifier: 'spur-mcp',
      UserPoolId: { Ref: poolRef },
      Scopes: [{ ScopeName: 'tools', ScopeDescription: expect.any(String) }],
    });
    expect(MCP_OAUTH_SCOPE).toBe('spur-mcp/tools');
  });

  it('WP-819 deliverable 6 the console client does not change', () => {
    const plain = synthAuthStack(
      parseEnvironmentConfig({ ...ENVIRONMENTS.test, account: DUMMY_ACCOUNTS.test }),
    );
    const [, before] = byName(plain, 'spur-test-console');
    const [, after] = byName(synthAuthStack(withMcp()), 'spur-test-console');
    expect(after.Properties).toEqual(before.Properties);
    expect(after.Properties.AllowedOAuthScopes).toEqual([...CONSOLE_OAUTH_SCOPES]);
  });

  it('WP-819 deliverable 6 token lifetimes and logout URLs come from config', () => {
    const template = synthAuthStack(
      withMcp({
        callbackUrls: CALLBACKS,
        logoutUrls: ['https://x.test/'],
        accessTokenMinutes: 5,
        refreshTokenDays: 1,
      }),
    );
    const [, mcp] = byName(template, 'spur-test-mcp');
    expect(mcp.Properties).toMatchObject({
      AccessTokenValidity: 5,
      IdTokenValidity: 5,
      RefreshTokenValidity: 1440,
      LogoutURLs: ['https://x.test/'],
    });
  });

  it('WP-819 deliverable 6 redirect URLs must be https, or http on a loopback host', () => {
    for (const bad of ['http://evil.test/cb', 'https://x.test/cb#frag', 'ftp://x.test/']) {
      expect(() => withMcp({ callbackUrls: [bad] }), bad).toThrow();
    }
    expect(() => withMcp({ callbackUrls: [] })).toThrow();
    expect(
      withMcp({ callbackUrls: ['http://127.0.0.1:9999/cb'] }).auth.mcpClient?.callbackUrls,
    ).toEqual(['http://127.0.0.1:9999/cb']);
  });
});

describe('WP-819 deliverable 5 CR-094 the API knows the MCP client', () => {
  it('WP-819 deliverable 5 AC8 the API gets the MCP client id in SPUR_MCP_CLIENT_IDS', () => {
    const app = new App({ outdir: tempDir('b819-synth-'), context: { ...SPUR_APP_CONTEXT } });
    const stacks = buildSpurApp(app, withMcp(), {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    const auth = Template.fromStack(stacks.auth);
    const api = Template.fromStack(stacks.api);
    const [clientId] = byName(auth, 'spur-test-mcp');
    const fn = resources(api, 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === 'spur-test-api',
    );
    if (fn === undefined) throw new Error('no api function');
    const vars = (fn[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    const imported = (vars.SPUR_MCP_CLIENT_IDS as { 'Fn::ImportValue': string })['Fn::ImportValue'];
    const outputs = Object.values(
      (auth.toJSON().Outputs ?? {}) as Record<
        string,
        { Value: unknown; Export?: { Name: string } }
      >,
    );
    expect(outputs.find((o) => o.Export?.Name === imported)?.Value).toEqual({ Ref: clientId });
  });
});
