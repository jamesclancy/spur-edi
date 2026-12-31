import { CfnOutput, Duration, SecretValue } from 'aws-cdk-lib';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AccountRecovery,
  type AttributeMapping,
  type CfnUserPoolClient,
  FeaturePlan,
  LambdaVersion,
  Mfa,
  OAuthScope,
  ProviderAttribute,
  ResourceServerScope,
  StandardThreatProtectionMode,
  UserPool,
  type UserPoolClient,
  UserPoolClientIdentityProvider,
  type UserPoolDomain,
  UserPoolIdentityProviderOidc,
  UserPoolIdentityProviderSaml,
  UserPoolIdentityProviderSamlMetadata,
  UserPoolOperation,
} from 'aws-cdk-lib/aws-cognito';
import { Effect, Policy, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import { ARecord, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { UserPoolDomainTarget } from 'aws-cdk-lib/aws-route53-targets';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { EnvironmentConfig } from '../config/index.ts';
import { type IdentityProviderConfig, missingEmailVerifiedMessage } from '../config/schema.ts';
import { SpurFunction } from '../constructs/spur-function.ts';
import type { FunctionCodeFactory, FunctionEntry } from '../functions/bundle.ts';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
import { hostedZoneOf } from './web-stack.ts';

/**
 * The console client's scopes (REQ-WEB-001). No `aws.cognito.signin.user.admin`, so its tokens
 * cannot change user attributes such as `email`; no `offline_access`, which Cognito refuses
 * (a code grant always returns a refresh token).
 */
export const CONSOLE_OAUTH_SCOPES = ['openid', 'email', 'profile'] as const;

/**
 * WP-819: the MCP resource server of the pool and its one scope. The hosted MCP server accepts
 * only access tokens of the MCP app client that hold `spur-mcp/tools` (REQ-MCP-002).
 */
export const MCP_RESOURCE_SERVER = 'spur-mcp';
export const MCP_SCOPE_NAME = 'tools';
export const MCP_OAUTH_SCOPE = `${MCP_RESOURCE_SERVER}/${MCP_SCOPE_NAME}`;

/**
 * The console's callback (`apps/web/src/app/auth/callback`) and the logout target its
 * `/auth/logout` route sends (`post_logout_redirect_uri`, the console's root).
 */
export function consoleClientUrls(config: EnvironmentConfig): {
  callbackUrls: string[];
  logoutUrls: string[];
} {
  const origin = `https://${config.domains.console}`;
  return { callbackUrls: [`${origin}/auth/callback`], logoutUrls: [`${origin}/`] };
}

/**
 * CR-039 option D: a federated provider maps `email` and `email_verified` only, each from the
 * provider's own claim; without a verified-email claim it is refused, naming the provider.
 */
export function federatedAttributeMapping(provider: IdentityProviderConfig): AttributeMapping {
  const { email, emailVerified } = provider.attributeMapping;
  if (emailVerified === undefined) throw new Error(missingEmailVerifiedMessage(provider.name));
  return {
    email: ProviderAttribute.other(email),
    emailVerified: ProviderAttribute.other(emailVerified),
  };
}

const THREAT_PROTECTION = {
  off: undefined,
  audit: StandardThreatProtectionMode.AUDIT_ONLY,
  enforced: StandardThreatProtectionMode.FULL_FUNCTION,
} as const;

/** The `pre-token-generation` trigger's entry (WP-711, CR-041). */
export const PRE_TOKEN_FUNCTION_ENTRY: FunctionEntry = {
  path: 'packages/adapters-aws/src/pre-token-lambda.ts',
  scriptSandbox: false,
  compiles: false,
};

export interface AuthStackProps extends SpurStackProps {
  /** Encrypts the console client's secret (REQ-SEC-003). */
  readonly key: IKey;
  /** How the trigger's code is made: the esbuild bundle, or a stub in tests. */
  readonly functionCode: FunctionCodeFactory;
}

/**
 * The Cognito user pool that issues the tokens the API and the console verify with generic OIDC
 * (WP-603b, ADR-010), and the console's confidential app client. The client secret goes straight
 * from the client into `spur/<env>/web/oidc-client`, which the console's loader reads (WP-603);
 * it never appears in a template, an output or a function environment.
 *
 * Per-tenant MFA (CR-041, WP-711): a pre-token-generation trigger (event version 2, which
 * customizes access tokens) on `userPool` states in the access token that the sign-in used TOTP,
 * and names the provider from the user's `identities` attribute (CR-091, WP-810).
 * Both feature plans the pool uses (Essentials, Plus) allow it.
 */
export class AuthStack extends SpurStack {
  readonly userPool: UserPool;
  readonly domain: UserPoolDomain;
  readonly consoleClient: UserPoolClient;
  readonly consoleClientSecret: Secret;
  /** `SPUR_OIDC_ISSUER` and `OIDC_ISSUER`: the pool's issuer, whose discovery serves the JWKS. */
  readonly issuer: string;
  /** `SPUR_OIDC_AUDIENCE` and `OIDC_CLIENT_ID`: Cognito access tokens carry it as `client_id`. */
  readonly clientId: string;
  /**
   * The hosted domain's origin (`OIDC_HOSTED_DOMAIN`): the console signs out at its `/logout` and
   * revokes refresh tokens at its `/oauth2/revoke`, which Cognito's discovery does not publish.
   */
  readonly hostedDomainUrl: string;
  /** `SPUR_OIDC_USERINFO_URI` (P6 note 4): the hosted domain's userinfo endpoint. */
  readonly userinfoUri: string;
  /** The pre-token-generation trigger (WP-711). */
  readonly preTokenFunction: SpurFunction;
  /**
   * WP-819: the MCP app client, when the config names one. Its id is the hosted MCP server's
   * audience (`client_id` of its access tokens) and the API's `SPUR_MCP_CLIENT_IDS` (CR-094).
   */
  readonly mcpClient: UserPoolClient | undefined;
  readonly mcpClientId: string | undefined;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);
    const { config } = props;
    const { auth } = config;
    const removalPolicy = removalPolicyOf(config);
    const name = `spur-${config.envName}`;
    const password = auth.passwordPolicy;

    this.userPool = new UserPool(this, 'UserPool', {
      userPoolName: name,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      // AC7: administrators create users unless the config opens sign-up.
      selfSignUpEnabled: auth.selfSignUp,
      // AC1, CR-039 option D: email is required and confirmed by code before a self-registered
      // account can sign in; a changed address stays unverified, and out of tokens, until
      // confirmed. Q-815: admin-created users rely on the API's verified-email rule.
      standardAttributes: { email: { required: true, mutable: true } },
      autoVerify: { email: true },
      keepOriginal: { email: true },
      accountRecovery: AccountRecovery.EMAIL_ONLY,
      passwordPolicy: {
        minLength: password.minLength,
        requireLowercase: password.requireLowercase,
        requireUppercase: password.requireUppercase,
        requireDigits: password.requireDigits,
        requireSymbols: password.requireSymbols,
        tempPasswordValidity: Duration.days(password.tempPasswordValidityDays),
      },
      // AC3, Q-699: any user may turn on TOTP; SMS and email codes are off.
      mfa: Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false, email: false },
      featurePlan: auth.threatProtection === 'off' ? FeaturePlan.ESSENTIALS : FeaturePlan.PLUS,
      ...(THREAT_PROTECTION[auth.threatProtection] === undefined
        ? {}
        : { standardThreatProtectionMode: THREAT_PROTECTION[auth.threatProtection] }),
      deletionProtection: config.deletionProtection,
      removalPolicy,
    });

    this.preTokenFunction = this.addPreTokenTrigger(props.functionCode);

    const providers = auth.identityProviders.map((provider) => this.addProvider(provider));

    if ('prefix' in auth.domain) {
      this.domain = this.userPool.addDomain('Domain', {
        cognitoDomain: { domainPrefix: auth.domain.prefix },
      });
      this.hostedDomainUrl = `https://${auth.domain.prefix}.auth.${config.region}.amazoncognito.com`;
    } else {
      const domainName = auth.domain.customDomain;
      const zone = hostedZoneOf(this, config);
      // Q-777: the region is us-east-1, where Cognito's custom domains need their certificate.
      const certificate = new Certificate(this, 'DomainCertificate', {
        domainName,
        validation: CertificateValidation.fromDns(zone),
      });
      this.domain = this.userPool.addDomain('Domain', {
        customDomain: { domainName, certificate },
      });
      new ARecord(this, 'DomainA', {
        zone,
        recordName: domainName,
        target: RecordTarget.fromAlias(new UserPoolDomainTarget(this.domain)),
      });
      this.hostedDomainUrl = `https://${domainName}`;
    }
    this.userinfoUri = `${this.hostedDomainUrl}/oauth2/userInfo`;

    const { tokenValidity } = auth;
    this.consoleClient = this.userPool.addClient('ConsoleClient', {
      userPoolClientName: `${name}-console`,
      generateSecret: true,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: CONSOLE_OAUTH_SCOPES.map((s) => OAuthScope.custom(s)),
        ...consoleClientUrls(config),
      },
      supportedIdentityProviders: [
        UserPoolClientIdentityProvider.COGNITO,
        ...providers.map((p) => UserPoolClientIdentityProvider.custom(p.providerName)),
      ],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.minutes(tokenValidity.accessTokenMinutes),
      idTokenValidity: Duration.minutes(tokenValidity.idTokenMinutes),
      refreshTokenValidity: Duration.days(tokenValidity.refreshTokenDays),
    });
    for (const provider of providers) this.consoleClient.node.addDependency(provider);
    const cfnClient = this.consoleClient.node.defaultChild as CfnUserPoolClient;
    // AC4: no password or SRP flow; the hosted pages and refresh only.
    cfnClient.explicitAuthFlows = ['ALLOW_REFRESH_TOKEN_AUTH'];

    // AC5: CloudFormation reads the attribute into the secret; the template holds a GetAtt only.
    this.consoleClientSecret = new Secret(this, 'OidcClientSecret', {
      secretName: `spur/${config.envName}/web/oidc-client`,
      description: `spur ${config.envName}: the console's Cognito app client secret`,
      encryptionKey: props.key,
      secretStringValue: SecretValue.resourceAttribute(cfnClient.attrClientSecret),
      removalPolicy,
    });

    this.issuer = `https://cognito-idp.${config.region}.amazonaws.com/${this.userPool.userPoolId}`;
    this.clientId = this.consoleClient.userPoolClientId;
    this.mcpClient = this.addMcpClient(providers);
    this.mcpClientId = this.mcpClient?.userPoolClientId;

    new CfnOutput(this, 'HostedDomain', {
      value: this.hostedDomainUrl,
      description: 'The hosted sign-in domain',
    });
  }

  /**
   * WP-819 deliverable 6: the MCP resource server and a public app client for MCP clients, apart
   * from the console's: authorization code only, no secret (a public client, so the MCP client must
   * use PKCE, which the MCP authorization spec requires), only the MCP resource's scope, short
   * access tokens and refresh. The pre-token trigger adds the MFA claim to its tokens too.
   * Q-1059: the API accepts its tokens too, as audiences listed in `SPUR_MCP_CLIENT_IDS`.
   */
  private addMcpClient(
    providers: readonly (UserPoolIdentityProviderOidc | UserPoolIdentityProviderSaml)[],
  ): UserPoolClient | undefined {
    const settings = this.config.auth.mcpClient;
    if (settings === undefined) return undefined;
    const name = `spur-${this.config.envName}-mcp`;
    const scope = new ResourceServerScope({
      scopeName: MCP_SCOPE_NAME,
      scopeDescription: 'Call the Spur MCP server as the signed-in user',
    });
    const server = this.userPool.addResourceServer('McpResourceServer', {
      identifier: MCP_RESOURCE_SERVER,
      userPoolResourceServerName: name,
      scopes: [scope],
    });
    const client = this.userPool.addClient('McpClient', {
      userPoolClientName: name,
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [OAuthScope.resourceServer(server, scope)],
        callbackUrls: settings.callbackUrls,
        ...(settings.logoutUrls.length === 0 ? {} : { logoutUrls: settings.logoutUrls }),
      },
      supportedIdentityProviders: [
        UserPoolClientIdentityProvider.COGNITO,
        ...providers.map((p) => UserPoolClientIdentityProvider.custom(p.providerName)),
      ],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.minutes(settings.accessTokenMinutes),
      idTokenValidity: Duration.minutes(settings.accessTokenMinutes),
      refreshTokenValidity: Duration.days(settings.refreshTokenDays),
    });
    for (const provider of providers) client.node.addDependency(provider);
    // No password or SRP flow: the hosted pages and refresh only.
    (client.node.defaultChild as CfnUserPoolClient).explicitAuthFlows = [
      'ALLOW_REFRESH_TOKEN_AUTH',
    ];
    return client;
  }

  /**
   * WP-711 deliverable 5, CR-041: the trigger, event version 2. It reads the user's MFA settings
   * with `AdminGetUser` on this pool only (Q-948). The grant is a policy of its own, not the
   * role's default policy, which the function depends on: the pool names the function, so the
   * function must not depend on the pool.
   */
  private addPreTokenTrigger(code: FunctionCodeFactory): SpurFunction {
    const { config } = this;
    const fn = new SpurFunction(this, 'PreTokenGeneration', {
      config,
      name: 'pre-token-generation',
      description: 'Cognito pre-token-generation trigger: MFA and provider in the access token',
      entry: PRE_TOKEN_FUNCTION_ENTRY,
      code,
      size: config.functions.preTokenGeneration,
      environment: { SPUR_RUNTIME: 'aws', SPUR_AWS_REGION: config.region },
    });
    this.userPool.addTrigger(
      UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
      fn.function,
      LambdaVersion.V2_0,
    );
    new Policy(this, 'PreTokenGenerationReadUsers', {
      roles: [fn.role],
      statements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ['cognito-idp:AdminGetUser'],
          resources: [this.userPool.userPoolArn],
        }),
      ],
    });
    return fn;
  }

  /** A SAML or OIDC provider from config (deliverable 2); none is added by default. */
  private addProvider(
    provider: IdentityProviderConfig,
  ): UserPoolIdentityProviderOidc | UserPoolIdentityProviderSaml {
    const attributeMapping = federatedAttributeMapping(provider);
    const id = `Provider${provider.name.replace(/[^A-Za-z0-9]/g, '')}`;
    if (provider.type === 'saml') {
      return new UserPoolIdentityProviderSaml(this, id, {
        userPool: this.userPool,
        name: provider.name,
        metadata: UserPoolIdentityProviderSamlMetadata.url(provider.metadataUrl),
        attributeMapping,
      });
    }
    return new UserPoolIdentityProviderOidc(this, id, {
      userPool: this.userPool,
      name: provider.name,
      issuerUrl: provider.issuer,
      clientId: provider.clientId,
      // Created by the operator; resolved at deploy, never in the template.
      clientSecret: SecretValue.secretsManager(
        `spur/${this.config.envName}/auth/idp/${provider.name}`,
      ).unsafeUnwrap(),
      scopes: provider.scopes,
      attributeMapping,
    });
  }
}
