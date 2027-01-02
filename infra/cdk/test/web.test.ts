import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import { ASSETS_PREFIX, CLIPS_CSP, CLIPS_PATH } from '../src/constructs/next-site.ts';
import { identityStatements, wildcardResourceViolations } from './iam.ts';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

// WP-603 deliverables 2 to 4: the console on CloudFront, S3 and Lambda, and its secrets.

type Resource = { Type: string; Properties: Record<string, unknown> };

const resources = (template: Template, type: string): [string, Resource][] =>
  Object.entries(template.findResources(type) as Record<string, Resource>);

const only = (template: Template, type: string): [string, Resource] => {
  const found = resources(template, type);
  expect(found, type).toHaveLength(1);
  return found[0] as [string, Resource];
};

const json = (value: unknown) => JSON.stringify(value);

describe.each(ENVIRONMENT_NAMES)('web stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const template = () => synthEnvironment(env).templates.web;
  const server = () => {
    const found = resources(template(), 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === `spur-${env}-web-server`,
    );
    if (found === undefined) throw new Error('no server function');
    return found;
  };
  const variables = () =>
    (server()[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;
  const distribution = () =>
    only(template(), 'AWS::CloudFront::Distribution')[1].Properties.DistributionConfig as Record<
      string,
      unknown
    >;

  it('WP-603 AC2 ADR-009 the server function runs Node.js 24 on arm64 behind the default behaviour', () => {
    const [id, fn] = server();
    expect(fn.Properties).toMatchObject({
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      Handler: 'index.handler',
      MemorySize: config.functions.webServer.memoryMiB,
      Timeout: config.functions.webServer.timeoutSeconds,
    });
    const [urlId] = only(template(), 'AWS::Lambda::Url');
    const origins = distribution().Origins as { Id: string; DomainName: unknown }[];
    const behaviour = distribution().DefaultCacheBehavior as Record<string, unknown>;
    const origin = origins.find((o) => o.Id === behaviour.TargetOriginId);
    expect(json(origin?.DomainName)).toContain(urlId);
    expect(json(template().toJSON().Resources[urlId])).toContain(id);
    expect(behaviour).toMatchObject({
      ViewerProtocolPolicy: 'redirect-to-https',
      AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
      // Managed CachingDisabled: every console page is dynamic.
      CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
    });
    // Response headers are the app's (WP-534): no policy overrides them.
    expect(behaviour.ResponseHeadersPolicyId).toBeUndefined();
  });

  it('WP-603 RC1 the console distribution has its own web ACL with a rate rule per browser IP', () => {
    const [aclId, acl] = only(template(), 'AWS::WAFv2::WebACL');
    expect(acl.Properties).toMatchObject({
      Name: `spur-${env}-console`,
      Scope: 'CLOUDFRONT',
      DefaultAction: { Allow: {} },
    });
    expect(json(distribution().WebACLId)).toContain(aclId);
    const rules = acl.Properties.Rules as {
      Name: string;
      Action: unknown;
      Statement: { RateBasedStatement: Record<string, unknown> };
    }[];
    expect(rules.map((r) => r.Name)).toEqual(['PerIp']);
    expect(rules[0]?.Action).toEqual({ Block: {} });
    // Keyed on the viewer's address at this edge, the browser itself; no scope-down.
    expect(rules[0]?.Statement.RateBasedStatement).toEqual({
      Limit: config.edge.waf.consolePerIpLimit,
      EvaluationWindowSec: config.edge.waf.evaluationWindowSeconds,
      AggregateKeyType: 'IP',
    });
  });

  it('WP-603 Q-775 CloudFront sends the origin secret to the server function, resolved at deploy', () => {
    const origins = distribution().Origins as {
      Id: string;
      OriginCustomHeaders?: { HeaderName: string; HeaderValue: unknown }[];
    }[];
    const behaviour = distribution().DefaultCacheBehavior as Record<string, unknown>;
    const origin = origins.find((o) => o.Id === behaviour.TargetOriginId);
    const headers = origin?.OriginCustomHeaders ?? [];
    expect(headers.map((h) => h.HeaderName)).toEqual(['x-spur-origin-secret']);
    const value = json(headers[0]?.HeaderValue);
    expect(value).toContain('{{resolve:secretsmanager:');
    expect(value).toMatch(/OriginSecret/);
    // The S3 assets origin gets no secret.
    for (const other of origins.filter((o) => o !== origin)) {
      expect(other.OriginCustomHeaders).toBeUndefined();
    }
  });

  it('WP-603 AC2 static assets come from a private bucket through origin access control', () => {
    const t = template();
    const [bucketId, bucket] = only(t, 'AWS::S3::Bucket');
    expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(json(bucket.Properties.BucketEncryption)).toMatch(/AES256|aws:kms/);
    const [oacId] = only(t, 'AWS::CloudFront::OriginAccessControl');
    const origins = distribution().Origins as Record<string, unknown>[];
    const s3 = origins.find((o) => json(o.DomainName).includes(bucketId)) as Record<
      string,
      unknown
    >;
    expect(s3.OriginPath).toBe(`/${ASSETS_PREFIX}`);
    expect(json(s3.OriginAccessControlId)).toContain(oacId);
    const behaviours = distribution().CacheBehaviors as Record<string, unknown>[];
    expect(behaviours.map((b) => b.PathPattern)).toEqual(['_next/static/*', CLIPS_PATH]);
    for (const behaviour of behaviours) expect(behaviour.TargetOriginId).toBe(s3.Id);
    // Only the distribution may read objects.
    const [, policy] = only(t, 'AWS::S3::BucketPolicy');
    const allows = (
      policy.Properties.PolicyDocument as { Statement: { Effect: string; Principal: unknown }[] }
    ).Statement.filter((s) => s.Effect === 'Allow');
    expect(allows.map((s) => s.Principal)).toEqual([{ Service: 'cloudfront.amazonaws.com' }]);
    expect(json(allows)).toMatch(/AWS:SourceArn/);
  });

  it('REQ-WEB-020 WP-1006 AC9 Q-1259 the landing clips come from the assets bucket, GET and HEAD only, with the security headers', () => {
    const t = template();
    const behaviour = (distribution().CacheBehaviors as Record<string, unknown>[]).find(
      (b) => b.PathPattern === CLIPS_PATH,
    );
    expect(behaviour).toBeDefined();
    expect(behaviour?.AllowedMethods).toEqual(['GET', 'HEAD']);
    expect(behaviour?.ViewerProtocolPolicy).toBe('redirect-to-https');
    // The managed CachingOptimized policy.
    expect(behaviour?.CachePolicyId).toBe('658327ea-f89d-4fab-a63d-7e88639e58f6');
    const [policyId, policy] = only(t, 'AWS::CloudFront::ResponseHeadersPolicy');
    expect(json(behaviour?.ResponseHeadersPolicyId)).toContain(policyId);
    const security = policy.Properties.ResponseHeadersPolicyConfig as {
      Name: string;
      SecurityHeadersConfig: Record<string, Record<string, unknown>>;
    };
    expect(security.Name).toBe(`spur-${env}-web-clips`);
    const headers = security.SecurityHeadersConfig;
    expect(headers.ContentSecurityPolicy?.ContentSecurityPolicy).toBe(CLIPS_CSP);
    expect(headers.ContentTypeOptions?.Override).toBe(true);
    expect(headers.FrameOptions?.FrameOption).toBe('DENY');
    expect(headers.ReferrerPolicy?.ReferrerPolicy).toBe('strict-origin-when-cross-origin');
    expect(headers.StrictTransportSecurity).toMatchObject({
      AccessControlMaxAgeSec: 31_536_000,
      IncludeSubdomains: true,
    });
  });

  it('WP-603 AC3 P6 note 1 SPUR_STORAGE_ORIGINS is the payload bucket regional origin; the API and app URLs are the domains', () => {
    const vars = variables();
    expect(json(vars.SPUR_STORAGE_ORIGINS)).toMatch(
      /https:\/\/.*PayloadBucket.*RegionalDomainName/,
    );
    expect(vars.SPUR_API_URL).toBe(`https://${config.domains.api}/graphql`);
    expect(vars.APP_URL).toBe(`https://${config.domains.console}`);
    expect(vars.SPUR_RUNTIME).toBe('aws');
  });

  it('WP-603 AC4 Q-692 no function environment holds a secret value; only ARNs of spur/<env>/web/*', () => {
    const t = template();
    for (const [, fn] of resources(t, 'AWS::Lambda::Function')) {
      const vars = (
        fn.Properties.Environment as { Variables?: Record<string, unknown> } | undefined
      )?.Variables;
      expect(Object.keys(vars ?? {})).not.toContain('SESSION_SECRET');
      expect(Object.keys(vars ?? {})).not.toContain('OIDC_CLIENT_SECRET');
      expect(json(vars ?? {})).not.toMatch(/resolve:secretsmanager|SecretString/);
    }
    const secrets = resources(t, 'AWS::SecretsManager::Secret').map(([id, s]) => [
      id,
      s.Properties,
    ]);
    expect(secrets.map(([, p]) => (p as { Name: string }).Name).sort()).toEqual([
      `spur/${env}/web/console-marker`,
      `spur/${env}/web/origin`,
      `spur/${env}/web/session`,
    ]);
    for (const [, p] of secrets) expect(json((p as { KmsKeyId: unknown }).KmsKeyId)).toMatch(/Key/);
    // WP-603b: the OIDC client secret is the auth stack's, written from the app client.
    const vars = variables();
    expect(json(vars.SPUR_WEB_SESSION_SECRET_ARN)).toMatch(/SessionSecret/);
    expect(json(vars.SPUR_WEB_OIDC_CLIENT_SECRET_ARN)).toMatch(/OidcClientSecret/);
    expect(json(vars.SPUR_WEB_ORIGIN_SECRET_ARN)).toMatch(/OriginSecret/);
    expect(json(vars.SPUR_WEB_CONSOLE_MARKER_ARN)).toMatch(/ConsoleMarker/);
    // The Parameters and Secrets extension serves them (Q-692 point 3).
    expect(json(server()[1].Properties.Layers)).toMatch(
      /AWS-Parameters-and-Secrets-Lambda-Extension-Arm64/,
    );
  });

  it('WP-603 AC4 REQ-SEC-011 only the server role reads the web secrets; its grants are pinned', () => {
    const t = template();
    const serverRole = json(server()[1].Properties.Role).match(/"([A-Za-z0-9]+)","Arn"/)?.[1];
    const reads = identityStatements(t).filter(({ statement }) =>
      json(statement.Action).includes('secretsmanager:'),
    );
    expect(reads.map(({ id }) => json(t.toJSON().Resources[id].Properties.Roles))).toEqual([
      json([{ Ref: serverRole }]),
    ]);
    const statements = identityStatements(t)
      .filter(({ id }) =>
        json(t.toJSON().Resources[id].Properties.Roles).includes(`${serverRole}"`),
      )
      .map(({ statement }) => statement);
    expect(statements.map((s) => s.Action)).toEqual([
      ['logs:CreateLogStream', 'logs:PutLogEvents'],
      // WP-605: active tracing.
      ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'],
      'secretsmanager:GetSecretValue',
      'kms:Decrypt',
    ]);
    expect(json(statements[2]?.Resource)).toMatch(
      /SessionSecret.*OidcClientSecret.*OriginSecret.*ConsoleMarker/,
    );
    expect(statements[1]?.Resource).toBe('*');
    expect(statements[3]?.Condition).toEqual({
      StringEquals: { 'kms:ViaService': ['secretsmanager.us-east-1.amazonaws.com'] },
    });
    // Every role has a fixed name.
    for (const [, role] of resources(t, 'AWS::IAM::Role')) {
      expect(String(role.Properties.RoleName)).toMatch(new RegExp(`^spur-${env}-web-`));
    }
  });

  it('WP-603 AC8 REQ-SEC-004 viewers need TLS 1.2 or later on the console domain', () => {
    const config_ = distribution();
    expect(config_.Aliases).toEqual([config.domains.console]);
    expect(config_.ViewerCertificate).toMatchObject({
      MinimumProtocolVersion: 'TLSv1.2_2021',
      SslSupportMethod: 'sni-only',
    });
    const [, cert] = only(template(), 'AWS::CertificateManager::Certificate');
    expect(cert.Properties).toMatchObject({
      DomainName: config.domains.console,
      ValidationMethod: 'DNS',
    });
  });

  it('WP-603 deliverable 7 Route 53 aliases for the console from config, with no lookup', () => {
    const records = resources(template(), 'AWS::Route53::RecordSet').map(([, r]) => r.Properties);
    expect(records.map((r) => r.Type).sort()).toEqual(['A', 'AAAA']);
    for (const r of records) {
      expect(r).toMatchObject({
        HostedZoneId: config.domains.hostedZoneId,
        Name: `${config.domains.console}.`,
      });
    }
    expect(synthEnvironment(env).assembly.manifest.missing ?? []).toEqual([]);
  });

  it('WP-603 AC9 REQ-SEC-011 no Resource "*" beyond the allow-list', () => {
    expect(wildcardResourceViolations(template())).toEqual([]);
  });
});
