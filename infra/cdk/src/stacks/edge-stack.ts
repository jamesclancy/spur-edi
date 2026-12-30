import { CfnOutput, Fn } from 'aws-cdk-lib';
import { AccessLogFormat } from 'aws-cdk-lib/aws-apigateway';
import {
  DomainName,
  HttpApi,
  HttpMethod,
  HttpStage,
  LogGroupLogDestination,
  PayloadFormatVersion,
  SecurityPolicy,
} from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  HttpVersion,
  OriginProtocolPolicy,
  OriginRequestPolicy,
  OriginSslPolicy,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { RecordTarget } from 'aws-cdk-lib/aws-route53';
import { ApiGatewayv2DomainProperties, CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import type { EnvironmentConfig } from '../config/index.ts';
import { ACCESS_LOG_FORMAT, type ApiStack } from './api-stack.ts';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
import { aliasRecords, hostedZoneOf } from './web-stack.ts';

/** The header CloudFront adds for the HTTP API (apps/api `ORIGIN_SECRET_HEADER`, Q-694). */
export const ORIGIN_SECRET_HEADER = 'x-spur-origin-secret';

/** The http-in route, the only one the mTLS domain serves (WP-603 AC7). */
const INBOUND_PATH = '/inbound/{tenant}/{channel}';

/** The header the console server adds to its API calls (apps/web `CONSOLE_MARKER_HEADER`). */
export const CONSOLE_MARKER_HEADER = 'x-spur-console';

export interface EdgeStackProps extends SpurStackProps {
  readonly api: ApiStack;
  /** The console marker secret (web stack): the API per-IP rule leaves such requests out. */
  readonly consoleMarker: ISecret;
}

/**
 * The API edge (WP-603 deliverables 5 to 7, Q-694): a CloudFront distribution on the API domain
 * with an AWS WAF web ACL in front of the HTTP API, which it reaches with the secret origin header
 * the functions require; and, when configured, a regional custom domain with mutual TLS on its own
 * HTTP API that routes only `POST /inbound/{tenant}/{channel}` to `inbound-http`. That domain has
 * no WAF (Q-694 point 2): API Gateway stage throttling is its limit.
 */
export class EdgeStack extends SpurStack {
  readonly distribution: Distribution;
  readonly webAcl: CfnWebACL;
  readonly mtlsApi: HttpApi | undefined;
  readonly truststoreBucket: Bucket | undefined;

  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);
    const { config, api } = props;
    const zone = hostedZoneOf(this, config);

    this.webAcl = new CfnWebACL(
      this,
      'ApiWebAcl',
      // A dynamic reference, resolved at deploy: the marker is not in the template.
      webAclProps(config, props.consoleMarker.secretValue.unsafeUnwrap()),
    );
    const certificate = new Certificate(this, 'ApiCertificate', {
      domainName: config.domains.api,
      validation: CertificateValidation.fromDns(zone),
    });
    const apiHost = Fn.select(2, Fn.split('/', api.httpApi.apiEndpoint));
    this.distribution = new Distribution(this, 'ApiDistribution', {
      comment: `spur-${config.envName}: API (GraphQL, http-in, health)`,
      domainNames: [config.domains.api],
      certificate,
      webAclId: this.webAcl.attrArn,
      // REQ-SEC-004: TLS 1.2 or later for viewers, and to the origin.
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: new HttpOrigin(apiHost, {
          protocolPolicy: OriginProtocolPolicy.HTTPS_ONLY,
          originSslProtocols: [OriginSslPolicy.TLS_V1_2],
          // A CloudFormation dynamic reference: the value is resolved at deploy and never
          // appears in the template (Q-694).
          customHeaders: { [ORIGIN_SECRET_HEADER]: api.originSecret.secretValue.unsafeUnwrap() },
        }),
        // API clients do not follow redirects on POST: plain HTTP is refused.
        viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
    });
    aliasRecords(
      this,
      'Api',
      zone,
      config.domains.api,
      RecordTarget.fromAlias(new CloudFrontTarget(this.distribution)),
    );
    new CfnOutput(this, 'ApiUrl', { value: `https://${config.domains.api}`, description: 'API' });

    if (config.mtls === undefined) {
      this.mtlsApi = undefined;
      this.truststoreBucket = undefined;
      return;
    }
    const { mtls } = config;
    this.truststoreBucket = new Bucket(this, 'Truststore', {
      bucketName: `spur-${config.envName}-mtls-truststore`,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      versioned: true,
      removalPolicy: removalPolicyOf(config),
    });
    const domain = new DomainName(this, 'MtlsDomain', {
      domainName: mtls.domain,
      certificate: new Certificate(this, 'MtlsCertificate', {
        domainName: mtls.domain,
        validation: CertificateValidation.fromDns(zone),
      }),
      securityPolicy: SecurityPolicy.TLS_1_2,
      mtls: {
        bucket: this.truststoreBucket,
        key: mtls.truststoreKey,
        ...(mtls.truststoreVersion === undefined ? {} : { version: mtls.truststoreVersion }),
      },
    });
    // Imported here, so the invoke permission lives in this stack and the API stack does not
    // depend on it.
    const inbound = LambdaFunction.fromFunctionAttributes(this, 'InboundHttp', {
      functionArn: api.inboundHttp.function.functionArn,
      sameEnvironment: true,
    });
    this.mtlsApi = new HttpApi(this, 'MtlsApi', {
      apiName: `spur-${config.envName}-inbound-mtls`,
      description: `spur ${config.envName}: http-in with mutual TLS (REQ-CH-008)`,
      createDefaultStage: false,
      // Reachable through the mTLS domain only.
      disableExecuteApiEndpoint: true,
    });
    const accessLogs = new LogGroup(this, 'MtlsAccessLogs', {
      logGroupName: `/aws/apigateway/spur-${config.envName}-inbound-mtls`,
      retention: config.logRetentionDays as RetentionDays,
      removalPolicy: removalPolicyOf(config),
    });
    new HttpStage(this, 'MtlsStage', {
      httpApi: this.mtlsApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: { ...config.edge.throttle },
      domainMapping: { domainName: domain },
      accessLogSettings: {
        destination: new LogGroupLogDestination(accessLogs),
        format: AccessLogFormat.custom(ACCESS_LOG_FORMAT),
      },
    });
    this.mtlsApi.addRoutes({
      path: INBOUND_PATH,
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration('MtlsInboundIntegration', inbound, {
        payloadFormatVersion: PayloadFormatVersion.VERSION_2_0,
      }),
    });
    aliasRecords(
      this,
      'Mtls',
      zone,
      mtls.domain,
      RecordTarget.fromAlias(
        new ApiGatewayv2DomainProperties(domain.regionalDomainName, domain.regionalHostedZoneId),
      ),
    );
    new CfnOutput(this, 'TruststoreBucketName', {
      value: this.truststoreBucket.bucketName,
      description: `Upload the mTLS truststore here as ${mtls.truststoreKey} before deploying`,
    });
  }
}

/** One rule's visibility settings: metrics and sampled requests on, named after the rule. */
export const wafVisibility = (metricName: string) => ({
  metricName,
  cloudWatchMetricsEnabled: true,
  sampledRequestsEnabled: true,
});

/** Requests to `/inbound/…`. */
const INBOUND_PREFIX = {
  byteMatchStatement: {
    fieldToMatch: { uriPath: {} },
    positionalConstraint: 'STARTS_WITH',
    searchString: '/inbound/',
    textTransformations: [{ priority: 0, type: 'NONE' }],
  },
};

/** Requests to `/sync/…` (WP-821): their bodies are documents, as on http-in. */
const SYNC_PREFIX = {
  byteMatchStatement: {
    fieldToMatch: { uriPath: {} },
    positionalConstraint: 'STARTS_WITH',
    searchString: '/sync/',
    textTransformations: [{ priority: 0, type: 'NONE' }],
  },
};

/** The paths whose bodies are EDI and other documents, never markup or scripts for a browser. */
const DOCUMENT_BODIES = { orStatement: { statements: [INBOUND_PREFIX, SYNC_PREFIX] } };

/** The AWS managed common rule set's rules that read the request body. */
export const COMMON_RULE_SET_BODY_RULES = [
  'SizeRestrictions_BODY',
  'EC2MetaDataSSRF_BODY',
  'GenericLFI_BODY',
  'GenericRFI_BODY',
  'CrossSiteScripting_BODY',
] as const;

/** The AWS managed common rule set, scoped down, with the named rules only counted. */
const commonRuleSet = (scopeDownStatement: object, countOnly: readonly string[]) => ({
  managedRuleGroupStatement: {
    vendorName: 'AWS',
    name: 'AWSManagedRulesCommonRuleSet',
    ruleActionOverrides: countOnly.map((name) => ({ name, actionToUse: { count: {} } })),
    scopeDownStatement,
  },
});

/**
 * The API's web ACL (WP-603 AC5, REQ-SEC-006, Q-694): a rate limit per inbound path, so one
 * tenant's channel cannot starve the others; a rate limit per client IP on every path, except for
 * requests carrying the console marker (`consoleMarker`, the console server's calls, limited per
 * browser by the console's own web ACL); and the AWS managed common rule set, whose body rules
 * only count on http-in and the synchronous endpoints (WP-821), whose bodies are EDI files.
 */
export function webAclProps(
  config: EnvironmentConfig,
  consoleMarker: string,
): ConstructorParameters<typeof CfnWebACL>[2] {
  const { waf } = config.edge;
  return {
    name: `spur-${config.envName}-api`,
    description: `spur ${config.envName}: API rate limits and managed rules (Q-694)`,
    scope: 'CLOUDFRONT',
    defaultAction: { allow: {} },
    visibilityConfig: wafVisibility(`spur-${config.envName}-api`),
    rules: [
      {
        name: 'InboundPerPath',
        priority: 0,
        action: { block: {} },
        statement: {
          rateBasedStatement: {
            limit: waf.inboundPerPathLimit,
            evaluationWindowSec: waf.evaluationWindowSeconds,
            aggregateKeyType: 'CUSTOM_KEYS',
            // The path is `/inbound/{tenant}/{channel}`: one counter per tenant and channel.
            // Decoded, then lower case: encoded variants of one path share a counter.
            customKeys: [
              {
                uriPath: {
                  textTransformations: [
                    { priority: 0, type: 'URL_DECODE' },
                    { priority: 1, type: 'LOWERCASE' },
                  ],
                },
              },
            ],
            scopeDownStatement: INBOUND_PREFIX,
          },
        },
        visibilityConfig: wafVisibility('InboundPerPath'),
      },
      {
        name: 'PerIp',
        priority: 1,
        action: { block: {} },
        statement: {
          rateBasedStatement: {
            limit: waf.perIpLimit,
            evaluationWindowSec: waf.evaluationWindowSeconds,
            aggregateKeyType: 'IP',
            // Requests without the exact console marker are counted, a wrong one included.
            scopeDownStatement: {
              notStatement: {
                statement: {
                  byteMatchStatement: {
                    fieldToMatch: { singleHeader: { Name: CONSOLE_MARKER_HEADER } },
                    positionalConstraint: 'EXACTLY',
                    searchString: consoleMarker,
                    textTransformations: [{ priority: 0, type: 'NONE' }],
                  },
                },
              },
            },
          },
        },
        visibilityConfig: wafVisibility('PerIp'),
      },
      {
        name: 'AwsCommonRuleSet',
        priority: 2,
        overrideAction: { none: {} },
        // GraphQL documents and mapping scripts are larger than the set's 8 KB body limit.
        statement: commonRuleSet({ notStatement: { statement: DOCUMENT_BODIES } }, [
          'SizeRestrictions_BODY',
        ]),
        visibilityConfig: wafVisibility('AwsCommonRuleSet'),
      },
      {
        // On http-in and `/sync/` the header, URI and query rules still block; the body rules
        // only count.
        name: 'AwsCommonRuleSetInbound',
        priority: 3,
        overrideAction: { none: {} },
        statement: commonRuleSet(DOCUMENT_BODIES, COMMON_RULE_SET_BODY_RULES),
        visibilityConfig: wafVisibility('AwsCommonRuleSetInbound'),
      },
    ],
  };
}
