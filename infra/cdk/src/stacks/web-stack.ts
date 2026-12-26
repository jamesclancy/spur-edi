import { CfnOutput } from 'aws-cdk-lib';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import {
  AaaaRecord,
  ARecord,
  HostedZone,
  type IHostedZone,
  RecordTarget,
} from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import { type ISecret, Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import type { EnvironmentConfig } from '../config/index.ts';
import { NextSite, type NextSiteCode } from '../constructs/next-site.ts';
import { type AuthStack, CONSOLE_OAUTH_SCOPES } from './auth-stack.ts';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
import { ORIGIN_SECRET_HEADER, wafVisibility } from './edge-stack.ts';
import { grantKey } from './grants.ts';

/** The environment's hosted zone by id and name: no lookup at synth (WP-603 deliverable 7). */
export function hostedZoneOf(scope: Construct, config: EnvironmentConfig): IHostedZone {
  return HostedZone.fromHostedZoneAttributes(scope, 'Zone', {
    hostedZoneId: config.domains.hostedZoneId,
    zoneName: config.domains.zoneName,
  });
}

/** IPv4 and IPv6 alias records for one host name. */
export function aliasRecords(
  scope: Construct,
  id: string,
  zone: IHostedZone,
  recordName: string,
  target: RecordTarget,
): void {
  new ARecord(scope, `${id}A`, { zone, recordName, target });
  new AaaaRecord(scope, `${id}Aaaa`, { zone, recordName, target });
}

export interface WebStackProps extends SpurStackProps {
  readonly key: IKey;
  readonly payloadBucket: IBucket;
  /** The user pool and the console's app client (WP-603b). */
  readonly auth: AuthStack;
  /** How the OpenNext output becomes CDK code (the build, or a stub in tests). */
  readonly webCode: () => NextSiteCode;
}

/**
 * The console (WP-603 deliverables 2 to 4): its OpenNext site on the console domain, and its
 * secrets in Secrets Manager (`spur/<env>/web/*`, KMS-encrypted), which only the server function
 * reads, through the Parameters and Secrets extension (Q-692 point 3). The OIDC client secret is
 * the auth stack's, written there from the Cognito app client (WP-603b).
 */
export class WebStack extends SpurStack {
  readonly site: NextSite;
  readonly sessionSecret: Secret;
  readonly oidcClientSecret: ISecret;
  /** What CloudFront sends to the server function (Q-775); the console's proxy requires it. */
  readonly originSecret: Secret;
  /**
   * What the server sends with its API calls; the API web ACL's per-IP rule leaves such requests
   * out, since they all come from a few shared Lambda addresses (the console ACL limits browsers).
   */
  readonly consoleMarker: Secret;
  readonly webAcl: CfnWebACL;

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const { config, key } = props;
    const { domains } = config;
    const removalPolicy = removalPolicyOf(config);
    const name = `spur-${config.envName}-web`;

    // iron-session needs at least 32 characters (apps/web env.ts).
    this.sessionSecret = new Secret(this, 'SessionSecret', {
      secretName: `spur/${config.envName}/web/session`,
      description: `spur ${config.envName}: console session cookie key`,
      encryptionKey: key,
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
      removalPolicy,
    });
    // In the auth stack beside the app client, so its value never crosses a stack (WP-603b AC5).
    this.oidcClientSecret = props.auth.consoleClientSecret;

    const edgeSecret = (id: string, secretName: string, description: string) =>
      new Secret(this, id, {
        secretName: `spur/${config.envName}/web/${secretName}`,
        description: `spur ${config.envName}: ${description}`,
        encryptionKey: key,
        generateSecretString: { passwordLength: 64, excludePunctuation: true },
        removalPolicy,
      });
    this.originSecret = edgeSecret('OriginSecret', 'origin', 'CloudFront origin header (Q-775)');
    this.consoleMarker = edgeSecret(
      'ConsoleMarker',
      'console-marker',
      'console marker for the API',
    );
    this.webAcl = new CfnWebACL(this, 'ConsoleWebAcl', consoleWebAclProps(config));

    const zone = hostedZoneOf(this, config);
    const certificate = new Certificate(this, 'ConsoleCertificate', {
      domainName: domains.console,
      validation: CertificateValidation.fromDns(zone),
    });

    this.site = new NextSite(this, 'Site', {
      name,
      code: props.webCode(),
      memoryMiB: config.functions.webServer.memoryMiB,
      timeoutSeconds: config.functions.webServer.timeoutSeconds,
      logRetentionDays: config.logRetentionDays,
      adotLayerArn: config.observability.adotLayerArn,
      removalPolicy,
      domainName: domains.console,
      certificate,
      webAclId: this.webAcl.attrArn,
      // A dynamic reference, resolved at deploy: the value is not in the template (Q-775).
      originHeaders: { [ORIGIN_SECRET_HEADER]: this.originSecret.secretValue.unsafeUnwrap() },
      environment: {
        SPUR_RUNTIME: 'aws',
        APP_URL: `https://${domains.console}`,
        // Server-side calls go through the API's CloudFront distribution and its WAF.
        SPUR_API_URL: `https://${domains.api}/graphql`,
        // P6 note 1, Q-480: the payload bucket's regional virtual-hosted origin, for the CSP's
        // connect-src (presigned uploads and downloads).
        SPUR_STORAGE_ORIGINS: `https://${props.payloadBucket.bucketRegionalDomainName}`,
        // WP-603b: the user pool's issuer and the console's app client; the redirect is
        // APP_URL/auth/callback, the client's callback URL. The client's scopes only: Cognito
        // refuses the local default's offline_access.
        OIDC_ISSUER: props.auth.issuer,
        OIDC_CLIENT_ID: props.auth.clientId,
        OIDC_SCOPE: CONSOLE_OAUTH_SCOPES.join(' '),
        // Sign-out ends the Cognito session at <domain>/logout, whose logout_uri, the console's
        // root, is the client's logout URL; the refresh token is revoked there too.
        OIDC_HOSTED_DOMAIN: props.auth.hostedDomainUrl,
        // Q-692: ARNs only; the values are read through the extension at start.
        SPUR_WEB_SESSION_SECRET_ARN: this.sessionSecret.secretArn,
        SPUR_WEB_OIDC_CLIENT_SECRET_ARN: this.oidcClientSecret.secretArn,
        SPUR_WEB_ORIGIN_SECRET_ARN: this.originSecret.secretArn,
        SPUR_WEB_CONSOLE_MARKER_ARN: this.consoleMarker.secretArn,
      },
    });

    // Only the server function may read the console's secrets (WP-603 AC4).
    const role = this.site.role;
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue'],
        resources: [
          this.sessionSecret.secretArn,
          this.oidcClientSecret.secretArn,
          this.originSecret.secretArn,
          this.consoleMarker.secretArn,
        ],
      }),
    );
    grantKey(role, { keyArn: key.keyArn, region: this.region }, { decrypt: ['secretsmanager'] });

    aliasRecords(
      this,
      'Console',
      zone,
      domains.console,
      RecordTarget.fromAlias(new CloudFrontTarget(this.site.distribution)),
    );
    new CfnOutput(this, 'ConsoleUrl', {
      value: `https://${domains.console}`,
      description: 'The console',
    });
  }
}

/**
 * The console's web ACL: a rate limit per browser IP, the real viewer address at this edge. It
 * replaces, for console traffic, the API ACL's per-IP rule, which would otherwise count every
 * user's calls against the few shared addresses the server function calls from.
 */
export function consoleWebAclProps(
  config: EnvironmentConfig,
): ConstructorParameters<typeof CfnWebACL>[2] {
  const { waf } = config.edge;
  return {
    name: `spur-${config.envName}-console`,
    description: `spur ${config.envName}: console rate limit per browser IP`,
    scope: 'CLOUDFRONT',
    defaultAction: { allow: {} },
    visibilityConfig: wafVisibility(`spur-${config.envName}-console`),
    rules: [
      {
        name: 'PerIp',
        priority: 0,
        action: { block: {} },
        statement: {
          rateBasedStatement: {
            limit: waf.consolePerIpLimit,
            evaluationWindowSec: waf.evaluationWindowSeconds,
            aggregateKeyType: 'IP',
          },
        },
        visibilityConfig: wafVisibility('ConsolePerIp'),
      },
    ],
  };
}
