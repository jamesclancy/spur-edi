import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AccountRootPrincipal, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { describe, expect, it } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT } from '../src/app.ts';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import {
  DUMMY_ACCOUNTS,
  ENVIRONMENT_NAMES,
  stubFunctionCode,
  stubTaskImage,
  stubWebCode,
  synthEnvironment,
} from './synth.ts';

type Resource = { Properties: Record<string, unknown>; DeletionPolicy?: string };
type Statement = { Effect: string; Principal?: unknown; Condition?: unknown; Action: unknown };

function domainOf(template: Template): Resource {
  const domains = Object.values(template.findResources('AWS::OpenSearchService::Domain'));
  expect(domains).toHaveLength(1);
  return domains[0] as Resource;
}

function hasWildcard(principal: unknown): boolean {
  if (principal === '*') return true;
  if (typeof principal !== 'object' || principal === null) return false;
  return Object.values(principal).some((v) => (Array.isArray(v) ? v.includes('*') : v === '*'));
}

function statementsOf(domain: Resource): Statement[] {
  const policy = domain.Properties.AccessPolicies as { Statement: Statement[] } | undefined;
  return policy?.Statement ?? [];
}

describe.each(ENVIRONMENT_NAMES)('search stack (%s)', (name) => {
  const config = loadEnvironmentConfig(name);

  it('REQ-SRCH-001 NFR-07 AC6 the domain is zone-aware across the configured AZs', () => {
    const domain = domainOf(synthEnvironment(name).templates.search);
    const cluster = domain.Properties.ClusterConfig as Record<string, unknown>;
    expect(domain.Properties.EngineVersion).toBe(`OpenSearch_${config.search.engineVersion}`);
    expect(cluster).toMatchObject({
      ZoneAwarenessEnabled: true,
      ZoneAwarenessConfig: { AvailabilityZoneCount: config.availabilityZones.length },
      InstanceCount: config.search.dataNodes,
      InstanceType: config.search.dataNodeInstanceType,
    });
    expect(Number(cluster.InstanceCount) % config.availabilityZones.length).toBe(0);
    if (config.search.masterNodes === undefined) {
      expect(cluster.DedicatedMasterEnabled).toBe(false);
    } else {
      expect(cluster).toMatchObject({
        DedicatedMasterEnabled: true,
        DedicatedMasterCount: config.search.masterNodes,
        DedicatedMasterType: config.search.masterNodeInstanceType,
      });
    }
  });

  it('REQ-SEC-004 AC6 encrypted at rest with the environment key, node-to-node, HTTPS with TLS 1.2', () => {
    const domain = domainOf(synthEnvironment(name).templates.search);
    const atRest = domain.Properties.EncryptionAtRestOptions as Record<string, unknown>;
    expect(atRest.Enabled).toBe(true);
    const key = JSON.stringify(atRest.KmsKeyId);
    expect(key).toContain('Fn::ImportValue');
    expect(key).toContain(`spur-${name}-keys`);
    expect(domain.Properties.NodeToNodeEncryptionOptions).toEqual({ Enabled: true });
    const endpoint = domain.Properties.DomainEndpointOptions as Record<string, unknown>;
    expect(endpoint.EnforceHTTPS).toBe(true);
    expect(String(endpoint.TLSSecurityPolicy)).toMatch(/^Policy-Min-TLS-1-2-/);
  });

  it('REQ-SEC-011 ADR-005 AC6 IAM access only: no fine-grained access control, no open principal', () => {
    const domain = domainOf(synthEnvironment(name).templates.search);
    const advanced = domain.Properties.AdvancedSecurityOptions as { Enabled?: boolean } | undefined;
    expect(advanced?.Enabled ?? false).toBe(false);
    expect(domain.Properties.VPCOptions).toBeUndefined();
    for (const s of statementsOf(domain)) {
      if (hasWildcard(s.Principal)) expect(s.Condition).toBeDefined();
    }
  });

  it('NFR-12 AC6 the domain is retained outside test', () => {
    const domain = domainOf(synthEnvironment(name).templates.search);
    expect(domain.DeletionPolicy).toBe(name === 'test' ? 'Delete' : 'Retain');
  });

  it('section 6 deliverable 6 exports the domain endpoint and ARN', () => {
    const { search } = synthEnvironment(name).templates;
    const outputs = search.findOutputs('*') as Record<string, { Export?: { Name: string } }>;
    expect(outputs.DomainEndpoint?.Export?.Name).toBe(`spur-${name}-search-endpoint`);
    expect(outputs.DomainArn?.Export?.Name).toBe(`spur-${name}-search-domain-arn`);
  });

  it('REQ-SEC-011 AC6 no Lambda function or custom resource is added to manage the domain', () => {
    const { search } = synthEnvironment(name).templates;
    search.resourceCountIs('AWS::Lambda::Function', 0);
    search.resourceCountIs('Custom::OpenSearchAccessPolicy', 0);
  });
});

describe('REQ-SEC-011 AC6 SearchStack.grantReadWrite', () => {
  function appWithRole(roleName: string | undefined) {
    const app = new App({
      outdir: mkdtempSync(join(tmpdir(), 'b601b-grant-')),
      context: { ...SPUR_APP_CONTEXT },
    });
    const config = loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test });
    const stacks = buildSpurApp(app, config, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    const later = new Stack(app, 'spur-test-later', {
      env: { account: config.account, region: config.region },
    });
    const role = new Role(later, 'IndexerRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      ...(roleName === undefined ? {} : { roleName }),
    });
    return { app, stacks, later, role };
  }

  it('REQ-SEC-011 AC6 names the role in the access policy and grants it HTTP actions on the domain', () => {
    const { stacks, later, role } = appWithRole('spur-test-indexer-later');
    stacks.search.grantReadWrite(role);
    const domain = domainOf(Template.fromStack(stacks.search));
    // The workers stack grants the indexer role; this test's role adds one more statement.
    const statements = statementsOf(domain).filter((s) =>
      JSON.stringify(s.Principal).includes(':role/spur-test-indexer-later'),
    );
    expect(statements).toHaveLength(1);
    const statement = statements[0] as Statement;
    expect(statement.Effect).toBe('Allow');
    expect(JSON.stringify(statement.Principal)).toContain(':role/spur-test-indexer-later');
    expect(hasWildcard(statement.Principal)).toBe(false);
    expect(statement.Action).toEqual(
      expect.arrayContaining(['es:ESHttpGet', 'es:ESHttpPost', 'es:ESHttpPut']),
    );
    expect(JSON.stringify(statement.Action)).not.toContain('es:*');

    const rolePolicies = Template.fromStack(later).findResources('AWS::IAM::Policy');
    const text = JSON.stringify(rolePolicies);
    expect(text).toContain('es:ESHttpGet');
    expect(text).toContain('spur-test-search');
  });

  it('REQ-SEC-011 AC6 a role in another stack without a fixed name is refused', () => {
    const { stacks, role } = appWithRole(undefined);
    expect(() => stacks.search.grantReadWrite(role)).toThrow(/roleName/);
  });

  it('REQ-SEC-011 AC6 a role in the search stack itself may be granted by reference', () => {
    const { stacks } = appWithRole(undefined);
    const local = new Role(stacks.search, 'LocalRole', {
      assumedBy: new AccountRootPrincipal(),
    });
    stacks.search.grantReadWrite(local);
    const domain = domainOf(Template.fromStack(stacks.search));
    expect(JSON.stringify(statementsOf(domain).map((s) => s.Principal))).toContain('LocalRole');
  });
});
