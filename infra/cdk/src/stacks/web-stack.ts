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
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { EnvironmentConfig } from '../config/index.ts';
import { NextSite, type NextSiteCode } from '../constructs/next-site.ts';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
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
  /** How the OpenNext output becomes CDK code (the build, or a stub in tests). */
  readonly webCode: () => NextSiteCode;
}

/**
 * The console (WP-603 deliverables 2 to 4): its OpenNext site on the console domain, and its two
 * secrets in Secrets Manager (`spur/<env>/web/*`, KMS-encrypted), which only the server function
 * reads, through the Parameters and Secrets extension (Q-692 point 3).
 */
export class WebStack extends SpurStack {
  readonly site: NextSite;
  readonly sessionSecret: Secret;
  readonly oidcClientSecret: Secret;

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
    // WP-603b writes the Cognito app client's secret here; the generated value is a stand-in that
    // the identity provider refuses.
    this.oidcClientSecret = new Secret(this, 'OidcClientSecret', {
      secretName: `spur/${config.envName}/web/oidc-client`,
      description: `spur ${config.envName}: console OIDC client secret (set by WP-603b)`,
      encryptionKey: key,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy,
    });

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
      removalPolicy,
      domainName: domains.console,
      certificate,
      environment: {
        SPUR_RUNTIME: 'aws',
        APP_URL: `https://${domains.console}`,
        // Server-side calls go through the API's CloudFront distribution and its WAF.
        SPUR_API_URL: `https://${domains.api}/graphql`,
        // P6 note 1, Q-480: the payload bucket's regional virtual-hosted origin, for the CSP's
        // connect-src (presigned uploads and downloads).
        SPUR_STORAGE_ORIGINS: `https://${props.payloadBucket.bucketRegionalDomainName}`,
        // WP-603b replaces these with the Cognito user pool's issuer and app client (Q-730).
        OIDC_ISSUER: config.oidc.issuer,
        OIDC_CLIENT_ID: config.oidc.audience,
        // Q-692: ARNs only; the values are read through the extension at start.
        SPUR_WEB_SESSION_SECRET_ARN: this.sessionSecret.secretArn,
        SPUR_WEB_OIDC_CLIENT_SECRET_ARN: this.oidcClientSecret.secretArn,
      },
    });

    // Only the server function may read the console's secrets (WP-603 AC4).
    const role = this.site.role;
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue'],
        resources: [this.sessionSecret.secretArn, this.oidcClientSecret.secretArn],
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
