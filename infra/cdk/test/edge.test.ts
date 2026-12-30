import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig, parseEnvironmentConfig } from '../src/config/index.ts';
import { test as testConfig } from '../src/config/test.ts';
import {
  COMMON_RULE_SET_BODY_RULES,
  CONSOLE_MARKER_HEADER,
  ORIGIN_SECRET_HEADER,
} from '../src/stacks/edge-stack.ts';
import { wildcardResourceViolations } from './iam.ts';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

// WP-603 deliverables 5 to 7 (Q-694): CloudFront and WAF in front of the HTTP API, the origin
// header the functions require, and the mTLS domain for http-in.

type Resource = { Type: string; Properties: Record<string, unknown> };

const resources = (template: Template, type: string): [string, Resource][] =>
  Object.entries(template.findResources(type) as Record<string, Resource>);

const only = (template: Template, type: string): [string, Resource] => {
  const found = resources(template, type);
  expect(found, type).toHaveLength(1);
  return found[0] as [string, Resource];
};

const json = (value: unknown) => JSON.stringify(value);

// biome-ignore lint/suspicious/noExplicitAny: CloudFormation JSON, read by path in the assertions
type Cfn = Record<string, any>;

type Rule = { Name: string; Priority: number; Statement: Cfn; Action?: unknown };

/**
 * How WAF evaluates the byte match statements used here (header name case-insensitive; transform
 * NONE; an absent header never matches), so a rule's scope can be checked against requests.
 */
function wafByteMatch(statement: Cfn, header: string | undefined): boolean {
  if (header === undefined) return false;
  expect(statement.TextTransformations).toEqual([{ Priority: 0, Type: 'NONE' }]);
  const search = String(statement.SearchString);
  switch (statement.PositionalConstraint) {
    case 'EXACTLY':
      return header === search;
    case 'STARTS_WITH':
      return header.startsWith(search);
    default:
      throw new Error(`unmodelled constraint ${statement.PositionalConstraint}`);
  }
}

describe.each(ENVIRONMENT_NAMES)('edge stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const template = () => synthEnvironment(env).templates.edge;
  const api = () => synthEnvironment(env).templates.api;
  const distribution = () =>
    only(template(), 'AWS::CloudFront::Distribution')[1].Properties.DistributionConfig as Cfn;
  const rules = () =>
    only(template(), 'AWS::WAFv2::WebACL')[1].Properties.Rules as unknown as Rule[];

  it('WP-603 AC5 REQ-SEC-006 the API distribution has a CLOUDFRONT web ACL', () => {
    const [aclId, acl] = only(template(), 'AWS::WAFv2::WebACL');
    expect(acl.Properties).toMatchObject({ Scope: 'CLOUDFRONT', DefaultAction: { Allow: {} } });
    expect(json(distribution().WebACLId)).toContain(aclId);
    expect(rules().map((r) => r.Name)).toEqual([
      'InboundPerPath',
      'PerIp',
      'AwsCommonRuleSet',
      'AwsCommonRuleSetInbound',
    ]);
  });

  it('WP-603 AC5 REQ-SEC-006 Q-694 a rate rule aggregated on the URI path, scoped to /inbound/, with the configured limit', () => {
    const rule = rules().find((r) => r.Name === 'InboundPerPath') as Rule;
    expect(rule.Action).toEqual({ Block: {} });
    const rate = rule.Statement.RateBasedStatement;
    expect(rate).toMatchObject({
      Limit: config.edge.waf.inboundPerPathLimit,
      EvaluationWindowSec: config.edge.waf.evaluationWindowSeconds,
      AggregateKeyType: 'CUSTOM_KEYS',
    });
    // Decoded before lower case, so `/inbound/a%2Fb` and `/inbound/a/b` share a counter.
    expect(rate.CustomKeys).toEqual([
      {
        UriPath: {
          TextTransformations: [
            { Priority: 0, Type: 'URL_DECODE' },
            { Priority: 1, Type: 'LOWERCASE' },
          ],
        },
      },
    ]);
    expect(rate.ScopeDownStatement.ByteMatchStatement).toMatchObject({
      FieldToMatch: { UriPath: {} },
      PositionalConstraint: 'STARTS_WITH',
      SearchString: '/inbound/',
    });
  });

  it('WP-603 AC5 a general rate rule per IP on every path', () => {
    const perIp = rules().find((r) => r.Name === 'PerIp') as Rule;
    expect(perIp.Action).toEqual({ Block: {} });
    expect(perIp.Statement.RateBasedStatement).toMatchObject({
      Limit: config.edge.waf.perIpLimit,
      AggregateKeyType: 'IP',
    });
  });

  it('WP-603 RC1 console-marked requests are not counted by the API per-IP rule; a wrong marker is', () => {
    const rate = (rules().find((r) => r.Name === 'PerIp') as Rule).Statement.RateBasedStatement;
    // Counted = scope-down matches = NOT (the console header equals the marker exactly).
    const match = rate.ScopeDownStatement.NotStatement.Statement.ByteMatchStatement;
    expect(match).toMatchObject({
      FieldToMatch: { SingleHeader: { Name: CONSOLE_MARKER_HEADER } },
      PositionalConstraint: 'EXACTLY',
      TextTransformations: [{ Priority: 0, Type: 'NONE' }],
    });
    // The marker is the web stack's secret, resolved at deploy: never a literal in the template.
    const search = json(match.SearchString);
    expect(search).toContain('{{resolve:secretsmanager:');
    expect(search).toMatch(/ConsoleMarker/);
    expect(search).toContain('SecretString');
    const counted = (header: string | undefined) => {
      const marker = 'the-marker';
      const statement = { ...match, SearchString: marker };
      return !wafByteMatch(statement, header);
    };
    expect(counted('the-marker')).toBe(false);
    expect(counted('the-markerX')).toBe(true);
    expect(counted('THE-MARKER')).toBe(true);
    expect(counted('')).toBe(true);
    expect(counted(undefined)).toBe(true);
  });

  it('WP-603 AC5 WP-821 the managed common rule set everywhere, with only its body rules counting on http-in and /sync/', () => {
    const groupOf = (name: string) =>
      (rules().find((r) => r.Name === name) as Rule).Statement.ManagedRuleGroupStatement;
    const common = groupOf('AwsCommonRuleSet');
    expect(common).toMatchObject({ VendorName: 'AWS', Name: 'AWSManagedRulesCommonRuleSet' });
    // WP-821: `/sync/` bodies are documents too, as on http-in.
    const prefixes = (statement: {
      OrStatement: { Statements: { ByteMatchStatement: Record<string, unknown> }[] };
    }) => statement.OrStatement.Statements.map((s) => s.ByteMatchStatement);
    const raw = [
      { PositionalConstraint: 'STARTS_WITH', SearchString: '/inbound/' },
      { PositionalConstraint: 'STARTS_WITH', SearchString: '/sync/' },
    ];
    expect(prefixes(common.ScopeDownStatement.NotStatement.Statement)).toMatchObject(raw);
    expect(common.RuleActionOverrides).toEqual([
      { Name: 'SizeRestrictions_BODY', ActionToUse: { Count: {} } },
    ]);
    const inbound = groupOf('AwsCommonRuleSetInbound');
    expect(inbound).toMatchObject({ VendorName: 'AWS', Name: 'AWSManagedRulesCommonRuleSet' });
    expect(prefixes(inbound.ScopeDownStatement)).toMatchObject(raw);
    // Header, URI and query rules still block on /inbound/ and /sync/; only the body rules count.
    expect(inbound.RuleActionOverrides).toEqual(
      COMMON_RULE_SET_BODY_RULES.map((name) => ({ Name: name, ActionToUse: { Count: {} } })),
    );
    for (const name of inbound.RuleActionOverrides.map((o: { Name: string }) => o.Name)) {
      expect(name).toMatch(/_BODY$/);
    }
  });

  it('WP-603 AC5 Q-694 point 3 the limits come from config', () => {
    const custom = parseEnvironmentConfig({
      ...testConfig,
      edge: {
        waf: {
          inboundPerPathLimit: 42,
          perIpLimit: 4242,
          consolePerIpLimit: 424,
          evaluationWindowSeconds: 60,
        },
      },
    });
    expect(custom.edge.waf).toEqual({
      inboundPerPathLimit: 42,
      perIpLimit: 4242,
      consolePerIpLimit: 424,
      evaluationWindowSeconds: 60,
    });
    // Documented defaults when an environment names none.
    const { edge: _edge, ...withoutEdge } = testConfig;
    expect(parseEnvironmentConfig(withoutEdge).edge).toEqual({
      waf: {
        inboundPerPathLimit: 600,
        perIpLimit: 3000,
        consolePerIpLimit: 3000,
        evaluationWindowSeconds: 300,
      },
      throttle: { rateLimit: 500, burstLimit: 1000 },
    });
    expect(() =>
      parseEnvironmentConfig({ ...testConfig, edge: { waf: { evaluationWindowSeconds: 30 } } }),
    ).toThrow(/evaluationWindowSeconds/);
  });

  it('WP-603 AC6 Q-694 CloudFront sends the origin secret to the HTTP API, with caching off and all methods', () => {
    const [origin] = distribution().Origins as Cfn[];
    expect(json(origin?.DomainName)).toMatch(/HttpApi.*ApiEndpoint/);
    expect(origin?.CustomOriginConfig).toEqual({
      OriginProtocolPolicy: 'https-only',
      OriginSSLProtocols: ['TLSv1.2'],
    });
    expect(origin?.OriginCustomHeaders).toHaveLength(1);
    const header = origin?.OriginCustomHeaders[0];
    expect(header.HeaderName).toBe(ORIGIN_SECRET_HEADER);
    // A dynamic reference to the API stack's secret: the value never appears in the template.
    expect(json(header.HeaderValue)).toMatch(
      /\{\{resolve:secretsmanager:.*OriginSecret.*SecretString/,
    );
    expect(distribution().DefaultCacheBehavior).toMatchObject({
      ViewerProtocolPolicy: 'https-only',
      AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
      CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
    });
  });

  it('WP-603 AC6 Q-692 both API functions get the origin secret ARN (never its value) and the extension', () => {
    const [, secret] = only(api(), 'AWS::SecretsManager::Secret');
    expect(secret.Properties.Name).toBe(`spur/${env}/edge/origin`);
    expect(json(secret.Properties.KmsKeyId)).toMatch(/Key/);
    for (const name of ['api', 'inbound-http']) {
      const [, fn] = resources(api(), 'AWS::Lambda::Function').find(
        ([, f]) => f.Properties.FunctionName === `spur-${env}-${name}`,
      ) as [string, Resource];
      const vars = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
      expect(json(vars.SPUR_ORIGIN_SECRET_ARN)).toMatch(/OriginSecret/);
      expect(json(vars)).not.toMatch(/resolve:secretsmanager/);
      expect(json(fn.Properties.Layers)).toMatch(
        /AWS-Parameters-and-Secrets-Lambda-Extension-Arm64/,
      );
    }
  });

  it('WP-603 Q-694 point 3 the HTTP API stages are throttled from config', () => {
    for (const t of [api(), template()]) {
      const [, stage] = only(t, 'AWS::ApiGatewayV2::Stage');
      expect(stage.Properties.DefaultRouteSettings).toMatchObject({
        ThrottlingRateLimit: config.edge.throttle.rateLimit,
        ThrottlingBurstLimit: config.edge.throttle.burstLimit,
      });
    }
  });

  it('WP-603 AC7 REQ-CH-008 the mTLS domain uses the configured truststore and serves only POST /inbound/{tenant}/{channel}', () => {
    const t = template();
    const mtls = config.mtls;
    if (mtls === undefined) throw new Error('every committed environment has an mTLS domain');
    const [bucketId, bucket] = only(t, 'AWS::S3::Bucket');
    expect(bucket.Properties).toMatchObject({
      BucketName: `spur-${env}-mtls-truststore`,
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    const [, domain] = only(t, 'AWS::ApiGatewayV2::DomainName');
    expect(domain.Properties.DomainName).toBe(mtls.domain);
    expect(json(domain.Properties.MutualTlsAuthentication)).toContain(bucketId);
    expect(json(domain.Properties.MutualTlsAuthentication)).toContain(`/${mtls.truststoreKey}`);
    const [apiId, mtlsApi] = only(t, 'AWS::ApiGatewayV2::Api');
    expect(mtlsApi.Properties.DisableExecuteApiEndpoint).toBe(true);
    const [, route] = only(t, 'AWS::ApiGatewayV2::Route');
    expect(route.Properties.RouteKey).toBe('POST /inbound/{tenant}/{channel}');
    const [, integration] = only(t, 'AWS::ApiGatewayV2::Integration');
    expect(json(integration.Properties.IntegrationUri)).toMatch(/InboundHttpFunction/);
    const [, mapping] = only(t, 'AWS::ApiGatewayV2::ApiMapping');
    expect(json(mapping.Properties.ApiId)).toContain(apiId);
    // inbound-http honours client certificates on this domain only.
    const inbound = resources(api(), 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === `spur-${env}-inbound-http`,
    ) as [string, Resource];
    expect(
      (inbound[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables
        .SPUR_MTLS_DOMAIN,
    ).toBe(mtls.domain);
  });

  it('WP-603 AC8 REQ-SEC-004 every viewer-facing endpoint requires TLS 1.2 or later', () => {
    expect(distribution().ViewerCertificate).toMatchObject({
      MinimumProtocolVersion: 'TLSv1.2_2021',
      SslSupportMethod: 'sni-only',
    });
    expect(distribution().Aliases).toEqual([config.domains.api]);
    const [, domain] = only(template(), 'AWS::ApiGatewayV2::DomainName');
    expect(json(domain.Properties.DomainNameConfigurations)).toContain(
      '"SecurityPolicy":"TLS_1_2"',
    );
    const web = synthEnvironment(env).templates.web;
    for (const t of [template(), web]) {
      for (const [, d] of resources(t, 'AWS::CloudFront::Distribution')) {
        const viewer = (d.Properties.DistributionConfig as Cfn).ViewerCertificate;
        expect(viewer.MinimumProtocolVersion).toBe('TLSv1.2_2021');
      }
    }
  });

  it('WP-603 deliverable 7 certificates and Route 53 aliases come from config, with no lookup', () => {
    const t = template();
    const certs = resources(t, 'AWS::CertificateManager::Certificate').map(([, c]) => c.Properties);
    expect(certs.map((c) => c.DomainName).sort()).toEqual(
      [config.domains.api, config.mtls?.domain].sort(),
    );
    for (const c of certs) expect(c.ValidationMethod).toBe('DNS');
    const records = resources(t, 'AWS::Route53::RecordSet').map(([, r]) => r.Properties);
    expect(records.map((r) => `${r.Type} ${r.Name}`).sort()).toEqual(
      [
        `A ${config.domains.api}.`,
        `AAAA ${config.domains.api}.`,
        `A ${config.mtls?.domain}.`,
        `AAAA ${config.mtls?.domain}.`,
      ].sort(),
    );
    for (const r of records) expect(r.HostedZoneId).toBe(config.domains.hostedZoneId);
    expect(synthEnvironment(env).assembly.manifest.missing ?? []).toEqual([]);
  });

  it('WP-603 AC9 REQ-SEC-011 no Resource "*" beyond the allow-list in the edge and API stacks', () => {
    expect(wildcardResourceViolations(template())).toEqual([]);
    expect(wildcardResourceViolations(api())).toEqual([]);
  });
});

describe('WP-603 config refinements', () => {
  it('WP-603 host names must sit in the hosted zone, and the console origin must be allowed', () => {
    expect(() =>
      parseEnvironmentConfig({
        ...testConfig,
        domains: { ...testConfig.domains, api: 'api.elsewhere.example' },
      }),
    ).toThrow(/domains\.api: must be in the hosted zone/);
    expect(() =>
      parseEnvironmentConfig({
        ...testConfig,
        consoleOrigins: ['https://other.test.spur.invalid'],
      }),
    ).toThrow(/consoleOrigins: must include https:\/\/console\.test\.spur\.invalid/);
  });

  it('WP-603 without mtls there is no mTLS domain', () => {
    const { mtls: _mtls, ...withoutMtls } = testConfig;
    expect(parseEnvironmentConfig(withoutMtls).mtls).toBeUndefined();
  });
});
