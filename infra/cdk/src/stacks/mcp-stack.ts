import { CfnOutput } from 'aws-cdk-lib';
import {
  BasePathMapping,
  DomainName,
  EndpointType,
  LambdaIntegration,
  MethodLoggingLevel,
  RestApi,
  SecurityPolicy,
} from 'aws-cdk-lib/aws-apigateway';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import { RecordTarget } from 'aws-cdk-lib/aws-route53';
import { ApiGatewayDomain } from 'aws-cdk-lib/aws-route53-targets';
import { CfnWebACL, CfnWebACLAssociation } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import type { EnvironmentConfig } from '../config/index.ts';
import { SpurFunction } from '../constructs/spur-function.ts';
import type { FunctionCodeFactory, FunctionEntry } from '../functions/bundle.ts';
import { MCP_OAUTH_SCOPE } from './auth-stack.ts';
import { SpurStack, type SpurStackProps } from './common.ts';
import { wafVisibility } from './edge-stack.ts';
import { aliasRecords, hostedZoneOf } from './web-stack.ts';

/** WP-819's Lambda entry of the hosted MCP server; no mapping scripts, no compiles. */
export const MCP_FUNCTION_ENTRY = {
  path: 'apps/mcp/src/hosted-lambda.ts',
  scriptSandbox: false,
  compiles: false,
} as const satisfies FunctionEntry;

/** The MCP endpoint's path: the protected resource is `https://<mcp.domainName>/mcp`. */
export const MCP_RESOURCE_PATH = '/mcp';

/** RFC 9728's well-known path of the protected resource metadata, plain and with the resource. */
export const MCP_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** The API Gateway stage the custom domain maps to. */
export const MCP_STAGE = 'live';

/** The resource URL (`SPUR_MCP_RESOURCE_URL`) of an environment with the MCP server on. */
export function mcpResourceUrl(config: EnvironmentConfig): string {
  if (config.mcp.domainName === undefined) throw new Error('mcp.domainName is not set');
  return `https://${config.mcp.domainName}${MCP_RESOURCE_PATH}`;
}

export interface McpStackProps extends SpurStackProps {
  /** The user pool's issuer (`SPUR_OIDC_ISSUER`). */
  readonly issuer: string;
  /** The MCP app client's id: the audience of the tokens the server accepts (WP-819). */
  readonly mcpClientId: string;
  readonly functionCode: FunctionCodeFactory;
}

/**
 * The hosted MCP server (WP-820, Q-956, REQ-MCP-001), built only when `mcp.enabled` is true. Its
 * own function outside the VPC with its own role, which holds nothing but its log group and
 * tracing: no table, bucket, secret, key or database (REQ-SEC-011); the server reaches Spur only
 * through the public API with the caller's token. In front, a regional REST API on the MCP
 * domain alone (the execute-api endpoint is off), with stage throttling and its own web ACL: a
 * per-IP rate rule and the managed rule groups of the API's web ACL. A REST API, because AWS WAF
 * associates with REST API stages and not with HTTP APIs; the handler takes its events too.
 */
export class McpStack extends SpurStack {
  readonly fn: SpurFunction;
  readonly api: RestApi;
  readonly webAcl: CfnWebACL;
  readonly domain: DomainName;

  constructor(scope: Construct, id: string, props: McpStackProps) {
    super(scope, id, props);
    const { config } = props;
    const { mcp } = config;
    const name = `spur-${config.envName}-mcp`;

    this.fn = new SpurFunction(this, 'Server', {
      config,
      name: 'mcp',
      description: 'Hosted MCP server (streamable HTTP, OAuth)',
      entry: MCP_FUNCTION_ENTRY,
      code: props.functionCode,
      size: mcp.function,
      environment: {
        SPUR_RUNTIME: 'aws',
        // The API through its CloudFront distribution and web ACL, as every client calls it.
        SPUR_API_URL: `https://${config.domains.api}`,
        SPUR_MCP_RESOURCE_URL: mcpResourceUrl(config),
        SPUR_OIDC_ISSUER: props.issuer,
        SPUR_MCP_OIDC_AUDIENCE: props.mcpClientId,
        SPUR_MCP_OIDC_SCOPES: MCP_OAUTH_SCOPE,
        SPUR_MCP_CALLS_PER_MINUTE: String(mcp.callsPerMinute),
        SPUR_MCP_ALLOWED_ORIGINS: mcp.allowedOrigins.join(','),
      },
    });

    this.api = new RestApi(this, 'Api', {
      restApiName: name,
      description: `spur ${config.envName}: hosted MCP server (WP-820)`,
      endpointTypes: [EndpointType.REGIONAL],
      // Reachable through the MCP domain only, so its web ACL cannot be bypassed.
      disableExecuteApiEndpoint: true,
      // No account-wide API Gateway logging role: the function's own log group is the log.
      cloudWatchRole: false,
      deployOptions: {
        stageName: MCP_STAGE,
        // Q-694 point 3 for this route: a ceiling behind the WAF rate rule.
        throttlingRateLimit: mcp.throttle.rateLimit,
        throttlingBurstLimit: mcp.throttle.burstLimit,
        // Execution logs would hold headers and bodies: off. Metrics feed the 5xx alarm.
        loggingLevel: MethodLoggingLevel.OFF,
        dataTraceEnabled: false,
        metricsEnabled: true,
      },
    });
    const integration = new LambdaIntegration(this.fn.function, { proxy: true });
    const mcpResource = this.api.root.addResource(MCP_RESOURCE_PATH.slice(1));
    for (const method of ['POST', 'GET', 'DELETE']) mcpResource.addMethod(method, integration);
    const metadata = this.api.root
      .addResource('.well-known')
      .addResource(MCP_METADATA_PATH.split('/')[2] ?? '');
    metadata.addMethod('GET', integration);
    metadata.addResource(MCP_RESOURCE_PATH.slice(1)).addMethod('GET', integration);

    const zone = hostedZoneOf(this, config);
    const domainName = mcp.domainName ?? '';
    this.domain = new DomainName(this, 'Domain', {
      domainName,
      certificate: new Certificate(this, 'Certificate', {
        domainName,
        validation: CertificateValidation.fromDns(zone),
      }),
      endpointType: EndpointType.REGIONAL,
      securityPolicy: SecurityPolicy.TLS_1_2,
    });
    new BasePathMapping(this, 'Mapping', {
      domainName: this.domain,
      restApi: this.api,
      stage: this.api.deploymentStage,
    });
    aliasRecords(
      this,
      'Mcp',
      zone,
      domainName,
      RecordTarget.fromAlias(new ApiGatewayDomain(this.domain)),
    );

    this.webAcl = new CfnWebACL(this, 'WebAcl', mcpWebAclProps(config));
    new CfnWebACLAssociation(this, 'WebAclAssociation', {
      resourceArn: this.api.deploymentStage.stageArn,
      webAclArn: this.webAcl.attrArn,
    });

    new CfnOutput(this, 'McpUrl', {
      value: mcpResourceUrl(config),
      description: 'Hosted MCP server: the URL MCP clients connect to',
    });
  }
}

/**
 * The MCP route's web ACL (WP-820 AC3): a per-IP rate rule, and the AWS managed common rule set
 * the API's web ACL uses, its body size rule only counted (tool calls carry JSON larger than the
 * set's 8 KB limit; the handler refuses bodies over 4 MiB).
 */
export function mcpWebAclProps(
  config: EnvironmentConfig,
): ConstructorParameters<typeof CfnWebACL>[2] {
  const name = `spur-${config.envName}-mcp`;
  return {
    name,
    // WAF descriptions allow no parentheses.
    description: `spur ${config.envName}: MCP server rate limit and managed rules, WP-820`,
    scope: 'REGIONAL',
    defaultAction: { allow: {} },
    visibilityConfig: wafVisibility(name),
    rules: [
      {
        name: 'McpPerIp',
        priority: 0,
        action: { block: {} },
        statement: {
          rateBasedStatement: {
            limit: config.mcp.perIpLimit,
            evaluationWindowSec: config.edge.waf.evaluationWindowSeconds,
            aggregateKeyType: 'IP',
          },
        },
        visibilityConfig: wafVisibility('McpPerIp'),
      },
      {
        name: 'McpAwsCommonRuleSet',
        priority: 1,
        overrideAction: { none: {} },
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesCommonRuleSet',
            ruleActionOverrides: [{ name: 'SizeRestrictions_BODY', actionToUse: { count: {} } }],
          },
        },
        visibilityConfig: wafVisibility('McpAwsCommonRuleSet'),
      },
    ],
  };
}
