import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import { DATABASE_PORT } from '../src/stacks/network-stack.ts';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Resource = { Type: string; Properties: Record<string, unknown> };
type Resources = Record<string, Resource>;

/** One resource of a type; fails when there is not exactly one. */
function only(resources: Resources): [string, Resource] {
  const entries = Object.entries(resources);
  expect(entries).toHaveLength(1);
  return entries[0] as [string, Resource];
}

/** True when a value imports the environment key from the keys stack. */
function isEnvironmentKey(value: unknown, env: string): boolean {
  const text = JSON.stringify(value ?? null);
  return text.includes('Fn::ImportValue') && text.includes(`spur-${env}-keys`);
}

/** Every string anywhere in a template. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) strings(item, out);
  }
  return out;
}

/** A string value, or an Fn::Join of strings, with each intrinsic reference shown as `<ref>`. */
function literalOf(value: unknown): string {
  if (typeof value === 'string') return value;
  const join = (value as { 'Fn::Join'?: [string, unknown[]] } | null)?.['Fn::Join'];
  if (join === undefined) return '<ref>';
  return join[1].map(literalOf).join(join[0]);
}

/** Every value under a property whose name looks like it holds a credential. */
function credentialValues(value: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(value)) for (const item of value) credentialValues(item, out);
  else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (/^(SecretString|MasterUserPassword|Password)$/i.test(key)) out.push(item);
      credentialValues(item, out);
    }
  }
  return out;
}

describe.each(ENVIRONMENT_NAMES)('data stack (%s)', (name) => {
  const config = loadEnvironmentConfig(name);

  it('NFR-07 REQ-SEC-004 AC1 Aurora PostgreSQL Serverless v2, major 17, encrypted with the environment key', () => {
    const { data } = synthEnvironment(name).templates;
    const [, cluster] = only(data.findResources('AWS::RDS::DBCluster') as Resources);
    const props = cluster.Properties;
    expect(props.Engine).toBe('aurora-postgresql');
    expect(props.EngineVersion).toBe(config.database.engineVersion);
    expect(String(props.EngineVersion)).toMatch(/^17\./);
    expect(props.StorageEncrypted).toBe(true);
    expect(isEnvironmentKey(props.KmsKeyId, name)).toBe(true);
    expect(props.ServerlessV2ScalingConfiguration).toEqual({
      MinCapacity: config.database.minCapacity,
      MaxCapacity: config.database.maxCapacity,
    });
  });

  it('NFR-07 AC1 a writer and a reader in different AZs, neither publicly accessible', () => {
    const { data } = synthEnvironment(name).templates;
    const instances = Object.values(data.findResources('AWS::RDS::DBInstance') as Resources);
    expect(instances).toHaveLength(2);
    for (const instance of instances) {
      expect(instance.Properties.DBInstanceClass).toBe('db.serverless');
      expect(instance.Properties.PubliclyAccessible).toBe(false);
    }
    const azs = instances.map((i) => i.Properties.AvailabilityZone);
    expect(new Set(azs).size).toBe(2);
    for (const az of azs) expect(config.availabilityZones).toContain(az);
  });

  it('REQ-SEC-011 AC1 the cluster sits in the application subnets', () => {
    const { data } = synthEnvironment(name).templates;
    const [, group] = only(data.findResources('AWS::RDS::DBSubnetGroup') as Resources);
    const subnets = JSON.stringify(group.Properties.SubnetIds);
    expect(subnets).toContain('Vpcapplication');
    expect(subnets).not.toMatch(/Vpcpublic|Vpcchannel/);
  });

  it('REQ-SEC-004 AC2 the cluster parameter group forces SSL', () => {
    const { data } = synthEnvironment(name).templates;
    const [groupId, group] = only(
      data.findResources('AWS::RDS::DBClusterParameterGroup') as Resources,
    );
    expect(group.Properties.Family).toBe('aurora-postgresql17');
    expect(group.Properties.Parameters).toMatchObject({ 'rds.force_ssl': '1' });
    const [, cluster] = only(data.findResources('AWS::RDS::DBCluster') as Resources);
    expect(cluster.Properties.DBClusterParameterGroupName).toEqual({ Ref: groupId });
  });

  it('REQ-SEC-004 Q-692 AC2 RDS Proxy requires TLS and authenticates only with the application secret', () => {
    const { data } = synthEnvironment(name).templates;
    const [, proxy] = only(data.findResources('AWS::RDS::DBProxy') as Resources);
    const appSecretId = secretIdNamed(name, `spur/${name}/db/app`);
    expect(proxy.Properties.RequireTLS).toBe(true);
    expect(proxy.Properties.EngineFamily).toBe('POSTGRESQL');
    expect(proxy.Properties.Auth).toEqual([
      expect.objectContaining({ AuthScheme: 'SECRETS', IAMAuth: 'DISABLED' }),
    ]);
    const auth = (proxy.Properties.Auth as { SecretArn: unknown }[])[0];
    expect(auth?.SecretArn).toEqual({ Ref: appSecretId });
    const subnets = JSON.stringify(proxy.Properties.VpcSubnetIds);
    expect(subnets).toContain('Vpcapplication');
    expect(subnets).not.toMatch(/Vpcpublic|Vpcchannel/);
  });

  it('REQ-SEC-011 Q-692 AC2 the proxy role reads only the application secret', () => {
    const { data } = synthEnvironment(name).templates;
    const appSecretId = secretIdNamed(name, `spur/${name}/db/app`);
    const ownerSecretId = secretIdNamed(name, `spur/${name}/db/owner`);
    const policies = Object.values(data.findResources('AWS::IAM::Policy') as Resources);
    const statements = policies.flatMap(
      (p) =>
        (
          p.Properties.PolicyDocument as {
            Statement: { Action: unknown; Resource: unknown; Condition?: unknown }[];
          }
        ).Statement,
    );
    const secretReads = statements.filter((s) =>
      JSON.stringify(s.Action).includes('secretsmanager:GetSecretValue'),
    );
    expect(secretReads.length).toBeGreaterThan(0);
    for (const s of secretReads) {
      expect(s.Resource).toEqual({ Ref: appSecretId });
      expect(JSON.stringify(s.Resource)).not.toContain(ownerSecretId);
    }
    // The environment key also encrypts the owner secret, payloads, the table and the domain:
    // the proxy may decrypt only through Secrets Manager, and only the application secret.
    const kms = statements.filter((s) => JSON.stringify(s.Action).includes('kms:'));
    expect(kms.length).toBeGreaterThan(0);
    for (const s of kms) {
      expect(s.Action).toBe('kms:Decrypt');
      expect(isEnvironmentKey(s.Resource, name)).toBe(true);
      expect(s.Condition).toEqual({
        StringEquals: {
          'kms:ViaService': `secretsmanager.${config.region}.amazonaws.com`,
          'kms:EncryptionContext:SecretARN': { Ref: appSecretId },
        },
      });
    }
  });

  it('NFR-12 AC3 AC4 every secret is retained outside test', () => {
    const { data } = synthEnvironment(name).templates;
    const secrets = Object.values(
      data.findResources('AWS::SecretsManager::Secret') as Record<
        string,
        Resource & { DeletionPolicy?: string; UpdateReplacePolicy?: string }
      >,
    );
    expect(secrets).toHaveLength(2);
    const policy = name === 'test' ? 'Delete' : 'Retain';
    for (const secret of secrets) {
      expect([secret.DeletionPolicy, secret.UpdateReplacePolicy]).toEqual([policy, policy]);
    }
  });

  it('NFR-12 AC3 backup retention and deletion protection follow the environment', () => {
    const { data } = synthEnvironment(name).templates;
    const [, cluster] = only(data.findResources('AWS::RDS::DBCluster') as Resources);
    expect(cluster.Properties.BackupRetentionPeriod).toBe(config.database.backupRetentionDays);
    if (name === 'prod') expect(cluster.Properties.BackupRetentionPeriod).toBe(35);
    expect(cluster.Properties.DeletionProtection).toBe(name !== 'test');
  });

  it('REQ-SEC-003 Q-692 AC4 the owner and application secrets are encrypted with the environment key', () => {
    const { data } = synthEnvironment(name).templates;
    const secrets = Object.values(data.findResources('AWS::SecretsManager::Secret') as Resources);
    expect(secrets.map((s) => s.Properties.Name).sort()).toEqual(
      [`spur/${name}/db/app`, `spur/${name}/db/owner`].sort(),
    );
    for (const secret of secrets) {
      expect(isEnvironmentKey(secret.Properties.KmsKeyId, name)).toBe(true);
      expect(secret.Properties.GenerateSecretString).toBeDefined();
      expect(secret.Properties.SecretString).toBeUndefined();
    }
    const usernames = secrets.map(
      (s) =>
        JSON.parse(
          (s.Properties.GenerateSecretString as { SecretStringTemplate: string })
            .SecretStringTemplate,
        ).username,
    );
    expect(usernames.sort()).toEqual(['spur_app', 'spur_owner']);
  });

  it('REQ-SEC-003 REQ-DB-006 AC4 no secret value appears in any synthesized template', () => {
    const { templates } = synthEnvironment(name);
    for (const template of Object.values(templates)) {
      const json = template.toJSON();
      for (const value of credentialValues(json)) {
        // WP-603b AC5: the console client's secret, read by CloudFormation from the app client.
        const getAtt = (value as { 'Fn::GetAtt'?: [string, string] } | null)?.['Fn::GetAtt'];
        if (getAtt?.[1] === 'ClientSecret') continue;
        // A credential property may only hold a dynamic reference resolved by CloudFormation.
        expect(literalOf(value)).toMatch(/^\{\{resolve:secretsmanager:[^{}]+\}\}$/);
      }
      for (const text of strings(json)) {
        expect(text).not.toMatch(/postgres(ql)?:\/\/[^/\s]*:[^@/\s]+@/);
      }
    }
  });

  it('REQ-SEC-003 AC4 the channel secret prefix is exported for later stacks', () => {
    const { data } = synthEnvironment(name).templates;
    const outputs = data.findOutputs('ChannelSecretArnPattern') as Record<
      string,
      { Value: unknown; Export: { Name: string } }
    >;
    const output = Object.values(outputs)[0];
    expect(JSON.stringify(output?.Value)).toContain(`:secret:spur/${name}/channels/*`);
    expect(output?.Export.Name).toBe(`spur-${name}-channel-secret-arn-pattern`);
  });

  it('section 6 deliverable 6 outputs the proxy and cluster endpoints and secret ARNs', () => {
    const { data } = synthEnvironment(name).templates;
    for (const output of [
      'ProxyEndpoint',
      'ClusterEndpoint',
      'ReaderEndpoint',
      'OwnerSecretArn',
      'AppSecretArn',
    ]) {
      expect(Object.keys(data.findOutputs(output))).toEqual([output]);
    }
  });

  it('REQ-SEC-011 AC7 the cluster and proxy use only their own security groups', () => {
    const { data } = synthEnvironment(name).templates;
    const [, cluster] = only(data.findResources('AWS::RDS::DBCluster') as Resources);
    const [, proxy] = only(data.findResources('AWS::RDS::DBProxy') as Resources);
    const [databaseGroup] = only(data.findResources('AWS::EC2::SecurityGroup') as Resources);
    expect(cluster.Properties.VpcSecurityGroupIds).toEqual([
      { 'Fn::GetAtt': [databaseGroup, 'GroupId'] },
    ]);
    const proxyGroups = proxy.Properties.VpcSecurityGroupIds as unknown[];
    expect(proxyGroups).toHaveLength(1);
    expect(JSON.stringify(proxyGroups)).toContain('RdsProxySecurityGroup');
  });

  it('REQ-SEC-011 AC7 only the proxy and migrate reach the cluster, on the database port', () => {
    const { data } = synthEnvironment(name).templates;
    const [databaseGroup, group] = only(data.findResources('AWS::EC2::SecurityGroup') as Resources);
    expect(group.Properties.SecurityGroupIngress).toBeUndefined();
    const rules = Object.values(data.findResources('AWS::EC2::SecurityGroupIngress') as Resources);
    const sources = rules.map((rule) => {
      expect(rule.Properties.GroupId).toEqual({ 'Fn::GetAtt': [databaseGroup, 'GroupId'] });
      expect(rule.Properties.IpProtocol).toBe('tcp');
      expect(rule.Properties.CidrIp).toBeUndefined();
      expect(rule.Properties.CidrIpv6).toBeUndefined();
      for (const port of [rule.Properties.FromPort, rule.Properties.ToPort]) {
        // The proxy's own rule uses the cluster's port attribute, which is DATABASE_PORT.
        expect(port === DATABASE_PORT || JSON.stringify(port).includes('Endpoint.Port')).toBe(true);
      }
      const source = JSON.stringify(rule.Properties.SourceSecurityGroupId);
      if (source.includes('RdsProxySecurityGroup')) return 'proxy';
      if (source.includes('MigrateSecurityGroup')) return 'migrate';
      return source;
    });
    expect(sources.sort()).toEqual(['migrate', 'proxy']);
    // Egress rules parented here open the proxy and migrate towards the cluster only.
    for (const rule of Object.values(
      data.findResources('AWS::EC2::SecurityGroupEgress') as Resources,
    )) {
      expect(rule.Properties.DestinationSecurityGroupId).toEqual({
        'Fn::GetAtt': [databaseGroup, 'GroupId'],
      });
      expect(rule.Properties.CidrIp).toBeUndefined();
      for (const port of [rule.Properties.FromPort, rule.Properties.ToPort]) {
        expect(port === DATABASE_PORT || JSON.stringify(port).includes('Endpoint.Port')).toBe(true);
      }
    }
  });

  it('REQ-SEC-011 AC7 only api and migrate reach the proxy, on the database port', () => {
    const { network } = synthEnvironment(name).templates;
    const groups = network.findResources('AWS::EC2::SecurityGroup') as Resources;
    const idOf = (prefix: string) => {
      const ids = Object.keys(groups).filter((id) => id.startsWith(prefix));
      expect(ids).toHaveLength(1);
      return ids[0] as string;
    };
    const proxy = idOf('RdsProxySecurityGroup');
    expect(groups[proxy]?.Properties.SecurityGroupIngress).toBeUndefined();
    const rules = Object.values(
      network.findResources('AWS::EC2::SecurityGroupIngress') as Resources,
    ).filter(
      (r) =>
        JSON.stringify(r.Properties.GroupId) ===
        JSON.stringify({ 'Fn::GetAtt': [proxy, 'GroupId'] }),
    );
    for (const rule of rules) {
      expect(rule.Properties).toMatchObject({
        IpProtocol: 'tcp',
        FromPort: DATABASE_PORT,
        ToPort: DATABASE_PORT,
      });
    }
    const sources = rules
      .map(
        (r) => (r.Properties.SourceSecurityGroupId as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0],
      )
      .sort();
    expect(sources).toEqual([idOf('ApiSecurityGroup'), idOf('MigrateSecurityGroup')].sort());
  });
});

/** The logical id of the data stack's secret with the given name. */
function secretIdNamed(env: (typeof ENVIRONMENT_NAMES)[number], secretName: string): string {
  const { data } = synthEnvironment(env).templates;
  const secrets = data.findResources('AWS::SecretsManager::Secret') as Resources;
  const ids = Object.keys(secrets).filter((id) => secrets[id]?.Properties.Name === secretName);
  expect(ids).toHaveLength(1);
  return ids[0] as string;
}
