import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENTS,
  type EnvironmentConfigInput,
  loadEnvironmentConfig,
  parseEnvironmentConfig,
} from '../src/config/index.ts';
import type { IdentityProviderConfig } from '../src/config/schema.ts';
import {
  CONSOLE_OAUTH_SCOPES,
  consoleClientUrls,
  federatedAttributeMapping,
} from '../src/stacks/auth-stack.ts';
import { identityStatements, wildcardResourceViolations } from './iam.ts';
import {
  ENVIRONMENT_NAMES,
  synthAuthStack,
  synthAuthStackWithStack,
  synthEnvironment,
} from './synth.ts';

// WP-603b: the Cognito user pool, the console's app client and the OIDC wiring (ADR-010).

type Resource = { Type: string; Properties: Record<string, unknown> };

const resources = (template: Template, type: string): [string, Resource][] =>
  Object.entries(template.findResources(type) as Record<string, Resource>);

const only = (template: Template, type: string): [string, Resource] => {
  const found = resources(template, type);
  expect(found, type).toHaveLength(1);
  return found[0] as [string, Resource];
};

const json = (value: unknown) => JSON.stringify(value);

/** The client secret attribute in rendered JSON: `{"Fn::GetAtt":[<client>,"ClientSecret"]}`. */
const CLIENT_SECRET_ATTRIBUTE = /"ClientSecret"\]/;

const repo = join(import.meta.dirname, '..', '..', '..');

/**
 * Replaces each `Fn::ImportValue` of the auth stack's exports with the exported value, so a
 * consumer's variable can be compared with what the auth stack defines.
 */
function throughExports(value: unknown, auth: Template): unknown {
  const outputs = (auth.toJSON().Outputs ?? {}) as Record<
    string,
    { Value: unknown; Export?: { Name: string } }
  >;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object') return v;
    const imported = (v as { 'Fn::ImportValue'?: unknown })['Fn::ImportValue'];
    if (typeof imported === 'string') {
      const output = Object.values(outputs).find((o) => o.Export?.Name === imported);
      if (output === undefined) throw new Error(`no auth export ${imported}`);
      return output.Value;
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  return walk(value);
}

function variablesOf(template: Template, functionName: string): Record<string, unknown> {
  const found = resources(template, 'AWS::Lambda::Function').find(
    ([, f]) => f.Properties.FunctionName === functionName,
  );
  if (found === undefined) throw new Error(`no function ${functionName}`);
  return (found[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;
}

/** A committed config with changes, validated. */
function variant(env: 'test' | 'prod', change: (auth: Record<string, unknown>) => void) {
  const input = structuredClone(ENVIRONMENTS[env]) as EnvironmentConfigInput & {
    auth: Record<string, unknown>;
  };
  change(input.auth);
  return parseEnvironmentConfig(input);
}

const OKTA: IdentityProviderConfig = {
  type: 'oidc',
  name: 'Okta',
  issuer: 'https://example.okta.com',
  clientId: 'spur-okta',
  scopes: ['openid', 'email'],
  attributeMapping: { email: 'email', emailVerified: 'email_verified' },
};
const ADFS = {
  type: 'saml',
  name: 'Corp-ADFS',
  metadataUrl: 'https://adfs.example.com/FederationMetadata/2007-06/FederationMetadata.xml',
  attributeMapping: {
    email: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
    emailVerified: 'urn:example:email-verified',
  },
};

describe.each(ENVIRONMENT_NAMES)('auth stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const template = () => synthEnvironment(env).templates.auth;
  const pool = () => only(template(), 'AWS::Cognito::UserPool');
  const client = () => only(template(), 'AWS::Cognito::UserPoolClient');
  const issuerOf = (poolId: string) => ({
    'Fn::Join': ['', [`https://cognito-idp.${config.region}.amazonaws.com/`, { Ref: poolId }]],
  });
  const prefix = (config.auth.domain as { prefix: string }).prefix;
  const userinfo = `https://${prefix}.auth.${config.region}.amazoncognito.com/oauth2/userInfo`;

  it('WP-603b AC1 CR-039 REQ-SEC-013 the pool signs in by email, requires it, auto-verifies it and keeps an unverified change out', () => {
    const [, p] = pool();
    expect(p.Properties).toMatchObject({
      UserPoolName: `spur-${env}`,
      UsernameAttributes: ['email'],
      AutoVerifiedAttributes: ['email'],
      UsernameConfiguration: { CaseSensitive: false },
      // A changed address stays unverified, and out of tokens, until its code is confirmed.
      UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: ['email'] },
      AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'verified_email', Priority: 1 }] },
    });
    const schema = p.Properties.Schema as { Name: string; Required?: boolean }[];
    expect(schema.find((a) => a.Name === 'email')).toMatchObject({ Required: true });
  });

  it('WP-603b deliverable 1 the password policy comes from config; deletion protection in staging and prod', () => {
    const [, p] = pool();
    const policy = config.auth.passwordPolicy;
    expect((p.Properties.Policies as { PasswordPolicy: unknown }).PasswordPolicy).toEqual({
      MinimumLength: policy.minLength,
      RequireLowercase: policy.requireLowercase,
      RequireUppercase: policy.requireUppercase,
      RequireNumbers: policy.requireDigits,
      RequireSymbols: policy.requireSymbols,
      TemporaryPasswordValidityDays: policy.tempPasswordValidityDays,
    });
    expect(p.Properties.DeletionProtection).toBe(env === 'test' ? 'INACTIVE' : 'ACTIVE');
    const plan = config.auth.threatProtection === 'off' ? 'ESSENTIALS' : 'PLUS';
    expect(p.Properties.UserPoolTier).toBe(plan);
    const mode = { off: undefined, audit: 'AUDIT', enforced: 'ENFORCED' }[
      config.auth.threatProtection
    ];
    expect(
      (p.Properties.UserPoolAddOns as { AdvancedSecurityMode?: string } | undefined)
        ?.AdvancedSecurityMode,
    ).toBe(mode);
  });

  it('WP-603b AC3 REQ-SEC-002 Q-699 MFA is OPTIONAL with TOTP only, no SMS', () => {
    const [, p] = pool();
    expect(p.Properties.MfaConfiguration).toBe('OPTIONAL');
    expect(p.Properties.EnabledMfas).toEqual(['SOFTWARE_TOKEN_MFA']);
    expect(p.Properties.SmsConfiguration).toBeUndefined();
  });

  it('WP-603b AC7 self sign-up is off in the committed config', () => {
    expect(config.auth.selfSignUp).toBe(false);
    const [, p] = pool();
    expect(p.Properties.AdminCreateUserConfig).toMatchObject({ AllowAdminCreateUserOnly: true });
  });

  it('WP-603b AC4 REQ-WEB-001 the console client: code grant only, openid email profile, a secret, exactly the console URLs', () => {
    const [, c] = client();
    const urls = consoleClientUrls(config);
    expect(urls).toEqual({
      callbackUrls: [`https://${config.domains.console}/auth/callback`],
      logoutUrls: [`https://${config.domains.console}/`],
    });
    expect(c.Properties).toMatchObject({
      ClientName: `spur-${env}-console`,
      GenerateSecret: true,
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthFlows: ['code'],
      CallbackURLs: urls.callbackUrls,
      LogoutURLs: urls.logoutUrls,
      // No password or SRP flow: sign-in goes through the hosted pages only.
      ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'],
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
      SupportedIdentityProviders: ['COGNITO'],
    });
    // Without aws.cognito.signin.user.admin the tokens cannot change user attributes.
    expect([...(c.Properties.AllowedOAuthScopes as string[])].sort()).toEqual(
      [...CONSOLE_OAUTH_SCOPES].sort(),
    );
    expect([...CONSOLE_OAUTH_SCOPES].sort()).toEqual(['email', 'openid', 'profile']);
  });

  it('WP-603b deliverable 3 token validity from config; the hosted domain is the configured prefix', () => {
    const [, c] = client();
    const { tokenValidity } = config.auth;
    expect(c.Properties).toMatchObject({
      AccessTokenValidity: tokenValidity.accessTokenMinutes,
      IdTokenValidity: tokenValidity.idTokenMinutes,
      RefreshTokenValidity: tokenValidity.refreshTokenDays * 24 * 60,
      TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
    });
    const [, domain] = only(template(), 'AWS::Cognito::UserPoolDomain');
    expect(domain.Properties.Domain).toBe(prefix);
    expect(domain.Properties.CustomDomainConfig).toBeUndefined();
  });

  it('WP-603b AC2 CR-039 no identity provider is added by default', () => {
    expect(config.auth.identityProviders).toEqual([]);
    expect(resources(template(), 'AWS::Cognito::UserPoolIdentityProvider')).toEqual([]);
  });

  it('WP-603b AC5 REQ-SEC-003 the client secret lands in spur/<env>/web/oidc-client and in no output or environment', () => {
    const t = template();
    const [clientId] = client();
    const [, secret] = only(t, 'AWS::SecretsManager::Secret');
    expect(secret.Properties.Name).toBe(`spur/${env}/web/oidc-client`);
    expect(secret.Properties.SecretString).toEqual({ 'Fn::GetAtt': [clientId, 'ClientSecret'] });
    expect(secret.Properties.GenerateSecretString).toBeUndefined();
    expect(json(secret.Properties.KmsKeyId)).toMatch(/spur-[a-z]+-keys/);
    const { templates } = synthEnvironment(env);
    for (const [name, other] of Object.entries(templates)) {
      const rendered = other.toJSON() as { Outputs?: unknown; Resources: Record<string, unknown> };
      // The attribute itself (`Fn::GetAtt [client, ClientSecret]`); the secret's ARN may be exported.
      expect(json(rendered.Outputs ?? {}), name).not.toMatch(CLIENT_SECRET_ATTRIBUTE);
      for (const [, fn] of resources(other, 'AWS::Lambda::Function')) {
        const vars = json(fn.Properties.Environment ?? {});
        expect(vars, name).not.toMatch(CLIENT_SECRET_ATTRIBUTE);
        expect(vars, name).not.toMatch(/resolve:secretsmanager|SecretString/);
      }
      // The secret resource is the only place the attribute is read.
      const readers = Object.entries(rendered.Resources).filter(([, r]) =>
        CLIENT_SECRET_ATTRIBUTE.test(json(r)),
      );
      const expected = name === 'auth' ? [only(t, 'AWS::SecretsManager::Secret')[0]] : [];
      expect(readers.map(([id]) => id)).toEqual(expected);
    }
    // The console's loader reads it by ARN (WP-603), and only its server role may.
    const web = templates.web;
    const vars = variablesOf(web, `spur-${env}-web-server`);
    expect(vars.SPUR_WEB_OIDC_CLIENT_SECRET_ARN).toEqual({
      'Fn::ImportValue': expect.stringContaining(`spur-${env}-auth:`),
    });
    const [secretId] = only(t, 'AWS::SecretsManager::Secret');
    expect(throughExports(vars.SPUR_WEB_OIDC_CLIENT_SECRET_ARN, t)).toEqual({ Ref: secretId });
    const reads = identityStatements(web).filter(({ statement }) =>
      json(statement.Action).includes('secretsmanager:GetSecretValue'),
    );
    expect(reads).toHaveLength(1);
    expect(json(reads[0]?.statement.Resource)).toContain(
      json(vars.SPUR_WEB_OIDC_CLIENT_SECRET_ARN),
    );
  });

  it('WP-603b AC6 REQ-API-002 P6 note 4 the api issuer, audience and userinfo URI come from the pool and its client', () => {
    const { templates } = synthEnvironment(env);
    const [poolId] = pool();
    const [clientId] = client();
    const vars = variablesOf(templates.api, `spur-${env}-api`);
    expect(throughExports(vars.SPUR_OIDC_ISSUER, template())).toEqual(issuerOf(poolId));
    expect(throughExports(vars.SPUR_OIDC_AUDIENCE, template())).toEqual({ Ref: clientId });
    expect(vars.SPUR_OIDC_USERINFO_URI).toBe(userinfo);
    // Discovery at the issuer serves the JWKS; no override.
    expect(vars.SPUR_OIDC_JWKS_URI).toBeUndefined();
  });

  it('WP-603b AC6 Q-730 every function of the app gets the pool issuer and client id, none a placeholder', () => {
    const { templates } = synthEnvironment(env);
    const [poolId] = pool();
    const [clientId] = client();
    let checked = 0;
    for (const [name, t] of Object.entries(templates)) {
      for (const [, fn] of resources(t, 'AWS::Lambda::Function')) {
        const vars = (fn.Properties.Environment as { Variables?: Record<string, unknown> })
          ?.Variables;
        if (vars?.SPUR_OIDC_ISSUER === undefined) continue;
        expect(throughExports(vars.SPUR_OIDC_ISSUER, template()), name).toEqual(issuerOf(poolId));
        expect(throughExports(vars.SPUR_OIDC_AUDIENCE, template()), name).toEqual({
          Ref: clientId,
        });
        checked += 1;
      }
    }
    // The eight workers (job-webhook, WP-813), job-ingest, api, inbound-http and import (WP-720).
    expect(checked).toBe(12);
    const rendered = json(Object.values(templates).map((t) => t.toJSON()));
    expect(rendered).not.toMatch(/auth\.[a-z.]*spur\.invalid/);
  });

  it('WP-603b AC6 REQ-WEB-001 the console server gets the same issuer and client id, and the client scopes', () => {
    const { templates } = synthEnvironment(env);
    const [poolId] = pool();
    const [clientId] = client();
    const vars = variablesOf(templates.web, `spur-${env}-web-server`);
    expect(throughExports(vars.OIDC_ISSUER, template())).toEqual(issuerOf(poolId));
    expect(throughExports(vars.OIDC_CLIENT_ID, template())).toEqual({ Ref: clientId });
    // Cognito refuses offline_access (the console's local default): the client's scopes only.
    expect(vars.OIDC_SCOPE).toBe(CONSOLE_OAUTH_SCOPES.join(' '));
    // The console derives its redirect from APP_URL, which is the client's callback origin.
    expect(`${vars.APP_URL}/auth/callback`).toBe(consoleClientUrls(config).callbackUrls[0]);
    expect(vars.OIDC_REDIRECT_URL).toBeUndefined();
    expect(Object.keys(vars)).not.toContain('OIDC_CLIENT_SECRET');
  });

  it('WP-603b REQ-WEB-002 sign-out: the console gets the hosted domain, and the logout_uri it sends is the client logout URL', () => {
    const { templates } = synthEnvironment(env);
    const vars = variablesOf(templates.web, `spur-${env}-web-server`);
    const hosted = `https://${prefix}.auth.${config.region}.amazoncognito.com`;
    expect(vars.OIDC_HOSTED_DOMAIN).toBe(hosted);
    expect(`${vars.OIDC_HOSTED_DOMAIN}/oauth2/userInfo`).toBe(userinfo);
    expect(only(template(), 'AWS::Cognito::UserPoolDomain')[1].Properties.Domain).toBe(prefix);
    // The console's /auth/logout sends logout_uri = new URL('/', APP_URL).href.
    const logoutUri = new URL('/', String(vars.APP_URL)).href;
    expect(client()[1].Properties.LogoutURLs).toEqual([logoutUri]);
  });

  it('WP-603b REQ-SEC-011 the auth stack has one role, the trigger\'s, and no Resource "*"', () => {
    const [roleId, role] = only(template(), 'AWS::IAM::Role');
    expect(role.Properties.RoleName).toBe(`spur-${env}-pre-token-generation`);
    expect(role.Properties.ManagedPolicyArns).toBeUndefined();
    for (const [, policy] of resources(template(), 'AWS::IAM::Policy')) {
      expect(policy.Properties.Roles).toEqual([{ Ref: roleId }]);
    }
    expect(wildcardResourceViolations(template())).toEqual([]);
  });

  it('WP-711 AC6 CR-041 the pre-token-generation trigger, event version 2, is attached to the pool', () => {
    const [fnId, fn] = only(template(), 'AWS::Lambda::Function');
    expect(fn.Properties.FunctionName).toBe(`spur-${env}-pre-token-generation`);
    expect(fn.Properties.Timeout).toBeLessThanOrEqual(5);
    const [poolId, p] = pool();
    expect(p.Properties.LambdaConfig).toEqual({
      PreTokenGenerationConfig: {
        LambdaArn: { 'Fn::GetAtt': [fnId, 'Arn'] },
        LambdaVersion: 'V2_0',
      },
    });
    // Essentials or Plus: the plans that allow access-token customization.
    expect(['ESSENTIALS', 'PLUS']).toContain(p.Properties.UserPoolTier);
    const [, permission] = only(template(), 'AWS::Lambda::Permission');
    expect(permission.Properties).toMatchObject({
      Action: 'lambda:InvokeFunction',
      FunctionName: { 'Fn::GetAtt': [fnId, 'Arn'] },
      Principal: 'cognito-idp.amazonaws.com',
      SourceArn: { 'Fn::GetAtt': [poolId, 'Arn'] },
    });
  });

  it('WP-810 AC5 CR-091 the trigger names the provider; only identities can supply it', () => {
    const [, fn] = only(template(), 'AWS::Lambda::Function');
    expect(fn.Properties.Description).toMatch(/provider/);
    // No custom attribute exists that a user or app client could write a provider name into.
    const [, p] = pool();
    const schema = (p.Properties.Schema ?? []) as { Name: string }[];
    expect(schema.filter((a) => a.Name.startsWith('custom:') || a.Name === 'identities')).toEqual(
      [],
    );
    for (const [, c] of resources(template(), 'AWS::Cognito::UserPoolClient')) {
      expect(c.Properties.AllowedOAuthScopes).not.toContain('aws.cognito.signin.user.admin');
      expect(c.Properties.WriteAttributes ?? []).not.toContain('identities');
    }
  });

  it('WP-711 Q-948 REQ-SEC-011 the trigger may read users of this pool only, with AdminGetUser only', () => {
    const [poolId] = pool();
    const cognito = identityStatements(template()).filter(({ statement }) =>
      [statement.Action].flat().some((a) => String(a).startsWith('cognito-idp:')),
    );
    expect(cognito.map(({ statement }) => statement)).toEqual([
      {
        Effect: 'Allow',
        Action: 'cognito-idp:AdminGetUser',
        Resource: { 'Fn::GetAtt': [poolId, 'Arn'] },
      },
    ]);
  });
});

describe('WP-603b auth config variants', () => {
  it('WP-603b AC7 self sign-up turns on only when the config says so', () => {
    const config = variant('test', (auth) => {
      auth.selfSignUp = true;
    });
    const [, p] = only(synthAuthStack(config), 'AWS::Cognito::UserPool');
    expect(p.Properties.AdminCreateUserConfig).toMatchObject({ AllowAdminCreateUserOnly: false });
    const withDefault = variant('test', (auth) => {
      delete auth.selfSignUp;
    });
    expect(withDefault.auth.selfSignUp).toBe(false);
  });

  it('WP-603b AC2 CR-039 REQ-SEC-002 a provider without an email_verified mapping fails synth naming it', () => {
    const refused = () =>
      variant('test', (auth) => {
        auth.identityProviders = [
          OKTA,
          { ...ADFS, attributeMapping: { email: ADFS.attributeMapping.email } },
        ];
      });
    expect(refused).toThrow(/identity provider "Corp-ADFS" must map email_verified/);
    expect(refused).toThrow(/auth\.identityProviders\.1\.attributeMapping\.emailVerified/);
    // The construct refuses it too, for a config built some other way.
    const { emailVerified: _dropped, ...email } = OKTA.attributeMapping;
    expect(() => federatedAttributeMapping({ ...OKTA, attributeMapping: email })).toThrow(
      /identity provider "Okta" must map email_verified/,
    );
  });

  it('WP-810 AC3 REQ-SEC-016 a platform provider may not take a tenant provider name', () => {
    for (const name of ['spur-abc', 'SPUR-tenant']) {
      expect(() =>
        variant('test', (auth) => {
          auth.identityProviders = [{ ...OKTA, name }];
        }),
      ).toThrow(/spur-/);
    }
    expect(() =>
      variant('test', (auth) => {
        auth.identityProviders = [{ ...OKTA, name: 'Spurious' }];
      }),
    ).not.toThrow();
  });

  it('WP-603b AC2 CR-039 federated providers map only email and email_verified, from config', () => {
    const config = variant('test', (auth) => {
      auth.identityProviders = [OKTA, ADFS];
    });
    const t = synthAuthStack(config);
    const found = resources(t, 'AWS::Cognito::UserPoolIdentityProvider');
    const providers = found.map(([, r]) => r.Properties);
    expect(providers.map((p) => [p.ProviderName, p.ProviderType])).toEqual([
      ['Okta', 'OIDC'],
      ['Corp-ADFS', 'SAML'],
    ]);
    expect(providers[0]?.AttributeMapping).toEqual({
      email: 'email',
      email_verified: 'email_verified',
    });
    expect(providers[1]?.AttributeMapping).toEqual({
      email: ADFS.attributeMapping.email,
      email_verified: ADFS.attributeMapping.emailVerified,
    });
    // The OIDC provider's client secret is resolved at deploy from Secrets Manager.
    const details = providers[0]?.ProviderDetails as Record<string, unknown>;
    expect(details).toMatchObject({
      client_id: 'spur-okta',
      oidc_issuer: 'https://example.okta.com',
      authorize_scopes: 'openid email',
    });
    expect(json(details.client_secret)).toContain(
      '{{resolve:secretsmanager:spur/test/auth/idp/Okta:SecretString:::}}',
    );
    expect(providers[1]?.ProviderDetails).toMatchObject({ MetadataURL: ADFS.metadataUrl });
    const [, c] = only(t, 'AWS::Cognito::UserPoolClient');
    // Each provider by reference, so the client is created after them.
    expect(c.Properties.SupportedIdentityProviders).toEqual([
      'COGNITO',
      ...found.map(([id]) => ({ Ref: id })),
    ]);
  });

  it('WP-603b deliverable 3 a custom hosted domain gets a certificate, an alias and the userinfo URI', () => {
    const config = variant('prod', (auth) => {
      auth.domain = { customDomain: 'auth.spur.invalid' };
    });
    const { template: t, stack } = synthAuthStackWithStack(config);
    const [, domain] = only(t, 'AWS::Cognito::UserPoolDomain');
    expect(domain.Properties.Domain).toBe('auth.spur.invalid');
    expect(stack.hostedDomainUrl).toBe('https://auth.spur.invalid');
    expect(stack.userinfoUri).toBe('https://auth.spur.invalid/oauth2/userInfo');
    const [certId, cert] = only(t, 'AWS::CertificateManager::Certificate');
    expect(cert.Properties).toMatchObject({
      DomainName: 'auth.spur.invalid',
      ValidationMethod: 'DNS',
    });
    expect(json(domain.Properties.CustomDomainConfig)).toContain(certId);
    const records = resources(t, 'AWS::Route53::RecordSet').map(([, r]) => r.Properties);
    expect(records.map((r) => [r.Type, r.Name])).toEqual([['A', 'auth.spur.invalid.']]);
    const outside = () =>
      variant('prod', (auth) => {
        auth.domain = { customDomain: 'auth.example.com' };
      });
    expect(outside).toThrow(/auth\.domain\.customDomain: must be in the hosted zone/);
  });
});

describe('WP-603b AC8 Q-690 the console sign-in e2e test uses the pool client settings', () => {
  it('WP-603b AC8 the e2e run sets the client scopes and a client secret; the callback route exists', () => {
    const run = readFileSync(join(repo, 'apps/web/e2e/run.ts'), 'utf8');
    expect(run).toContain(`OIDC_SCOPE: '${CONSOLE_OAUTH_SCOPES.join(' ')}'`);
    expect(run).toMatch(/OIDC_CLIENT_SECRET: /);
    expect(existsSync(join(repo, 'apps/web/src/app/auth/callback/route.ts'))).toBe(true);
    const spec = readFileSync(join(repo, 'apps/web/e2e/shell.spec.ts'), 'utf8');
    expect(spec).toContain('WP-603b AC8');
  });
});

describe('WP-603b deliverable 5 README', () => {
  it('WP-711 CR-041 notes how per-tenant MFA is enforced, replacing the Q-699 gap note', () => {
    const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8');
    expect(readme).not.toMatch(/per-tenant MFA is not enforced/i);
    expect(readme).toMatch(/Per-tenant MFA \(CR-041\)/);
  });
});
