import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Resources = Record<string, { Type: string; Properties?: Record<string, unknown> }>;

const REQUIRED_IPV4_DENIES = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  '127.0.0.0/8',
  '224.0.0.0/4',
];
const REQUIRED_IPV6_DENIES = ['::/96', 'fc00::/7', 'fe80::/10', 'ff00::/8'];

/** The logical id a `{ Ref }` value points at. */
function refOf(value: unknown): string | undefined {
  return (value as { Ref?: string } | undefined)?.Ref;
}

/** Logical ids of the subnets of one group, from the `aws-cdk:subnet-name` tag. */
function subnetIds(resources: Resources, group: string): string[] {
  return Object.entries(resources)
    .filter(([, r]) => r.Type === 'AWS::EC2::Subnet')
    .filter(([, r]) =>
      ((r.Properties?.Tags as { Key: string; Value: string }[]) ?? []).some(
        (t) => t.Key === 'aws-cdk:subnet-name' && t.Value === group,
      ),
    )
    .map(([id]) => id);
}

function routeTableOf(resources: Resources, subnetId: string): string {
  const assoc = Object.values(resources).find(
    (r) =>
      r.Type === 'AWS::EC2::SubnetRouteTableAssociation' &&
      refOf(r.Properties?.SubnetId) === subnetId,
  );
  return refOf(assoc?.Properties?.RouteTableId) ?? '';
}

function routesOf(resources: Resources, routeTableId: string) {
  return Object.values(resources).filter(
    (r) => r.Type === 'AWS::EC2::Route' && refOf(r.Properties?.RouteTableId) === routeTableId,
  );
}

function aclOf(resources: Resources, subnetId: string): string | undefined {
  const assoc = Object.values(resources).find(
    (r) =>
      r.Type === 'AWS::EC2::SubnetNetworkAclAssociation' &&
      refOf(r.Properties?.SubnetId) === subnetId,
  );
  return refOf(assoc?.Properties?.NetworkAclId);
}

describe.each(ENVIRONMENT_NAMES)('network stack (%s)', (name) => {
  const config = loadEnvironmentConfig(name);
  const azCount = config.availabilityZones.length;

  it('REQ-ARC-004 NFR-07 AC2 the VPC spans the configured AZs with one NAT gateway and EIP per AZ', () => {
    const { network } = synthEnvironment(name).templates;
    network.resourceCountIs('AWS::EC2::VPC', 1);
    network.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: config.vpcCidr });
    const resources = network.toJSON().Resources as Resources;
    const subnetAzs = new Set(
      Object.values(resources)
        .filter((r) => r.Type === 'AWS::EC2::Subnet')
        .map((r) => r.Properties?.AvailabilityZone),
    );
    expect([...subnetAzs].sort()).toEqual([...config.availabilityZones].sort());
    network.resourceCountIs('AWS::EC2::NatGateway', azCount);
    network.resourceCountIs('AWS::EC2::EIP', azCount);
    const natAzs = Object.values(resources)
      .filter((r) => r.Type === 'AWS::EC2::NatGateway')
      .map((r) => {
        const subnet = refOf(r.Properties?.SubnetId) ?? '';
        return resources[subnet]?.Properties?.AvailabilityZone;
      });
    expect(new Set(natAzs).size).toBe(azCount);
    // Each NAT gateway uses its own Elastic IP.
    const allocations = Object.values(resources)
      .filter((r) => r.Type === 'AWS::EC2::NatGateway')
      .map((r) => JSON.stringify(r.Properties?.AllocationId));
    expect(new Set(allocations).size).toBe(azCount);
  });

  it('REQ-ARC-004 AC2 the Elastic IPs are stack outputs, one per AZ and one joined list', () => {
    const { network } = synthEnvironment(name).templates;
    const outputs = network.toJSON().Outputs as Record<string, { Value: unknown }>;
    const eipIds = Object.entries(network.toJSON().Resources as Resources)
      .filter(([, r]) => r.Type === 'AWS::EC2::EIP')
      .map(([id]) => id)
      .sort();
    const single = Object.entries(outputs)
      .filter(([key]) => /^NatElasticIp\d+$/.test(key))
      .map(([, o]) => (o.Value as { Ref: string }).Ref)
      .sort();
    expect(single).toEqual(eipIds);
    network.hasOutput('EgressAddresses', {
      Value: { 'Fn::Join': [',', Match.arrayWith([{ Ref: eipIds[0] }])] },
      Export: { Name: `spur-${name}-egress-addresses` },
    });
  });

  it('REQ-ARC-004 Q-701 AC2 the Elastic IPs are retained where the config retains resources', () => {
    const { network } = synthEnvironment(name).templates;
    const policy = config.removalPolicy === 'retain' ? 'Retain' : 'Delete';
    network.allResources('AWS::EC2::EIP', { DeletionPolicy: policy });
  });

  it('REQ-SEC-012 CR-038 Q-701 AC3 channel subnets route out only through a NAT gateway', () => {
    const resources = synthEnvironment(name).templates.network.toJSON().Resources as Resources;
    const channel = subnetIds(resources, 'channel');
    expect(channel).toHaveLength(azCount);
    for (const subnet of channel) {
      const routes = routesOf(resources, routeTableOf(resources, subnet));
      expect(routes).toHaveLength(1);
      expect(routes[0]?.Properties).toMatchObject({ DestinationCidrBlock: '0.0.0.0/0' });
      expect(routes[0]?.Properties?.NatGatewayId).toBeDefined();
      expect(routes[0]?.Properties?.GatewayId).toBeUndefined();
    }
  });

  it('REQ-SEC-012 CR-038 Q-701 AC3 the channel NACL denies internal ranges except the resolver', () => {
    const { network } = synthEnvironment(name).templates;
    const resources = network.toJSON().Resources as Resources;
    const channel = subnetIds(resources, 'channel');
    const acls = new Set(channel.map((s) => aclOf(resources, s)));
    expect(acls.size).toBe(1);
    const aclId = [...acls][0];
    expect(aclId).toBeDefined();
    const entries = Object.values(resources)
      .filter((r) => r.Type === 'AWS::EC2::NetworkAclEntry')
      .map((r) => r.Properties ?? {})
      .filter((p) => (p.NetworkAclId as { Ref: string }).Ref === aclId)
      .filter((p) => p.Egress === true)
      .sort((a, b) => (a.RuleNumber as number) - (b.RuleNumber as number));

    const denyV4 = entries
      .filter((e) => e.RuleAction === 'deny' && e.CidrBlock !== undefined)
      .map((e) => e.CidrBlock);
    expect(denyV4).toEqual(expect.arrayContaining([config.vpcCidr, ...REQUIRED_IPV4_DENIES]));
    const denyV6 = entries
      .filter((e) => e.RuleAction === 'deny' && e.Ipv6CidrBlock !== undefined)
      .map((e) => e.Ipv6CidrBlock);
    expect(denyV6).toEqual(expect.arrayContaining(REQUIRED_IPV6_DENIES));

    // The resolver (VPC base + 2) is allowed on port 53 before any deny; everything else
    // public is allowed after the denies.
    const resolver = config.vpcCidr.replace(/\.0\/\d+$/, '.2/32');
    const allowResolver = entries.filter(
      (e) => e.RuleAction === 'allow' && e.CidrBlock === resolver,
    );
    expect(allowResolver.map((e) => e.Protocol).sort()).toEqual([17, 6]);
    for (const e of allowResolver) expect(e.PortRange).toEqual({ From: 53, To: 53 });
    const firstDeny = Math.min(
      ...entries.filter((e) => e.RuleAction === 'deny').map((e) => e.RuleNumber as number),
    );
    for (const e of allowResolver) expect(e.RuleNumber as number).toBeLessThan(firstDeny);
    const allowAll = entries.filter(
      (e) =>
        e.RuleAction === 'allow' && (e.CidrBlock === '0.0.0.0/0' || e.Ipv6CidrBlock === '::/0'),
    );
    expect(allowAll).toHaveLength(2);
    const lastDeny = Math.max(
      ...entries.filter((e) => e.RuleAction === 'deny').map((e) => e.RuleNumber as number),
    );
    for (const e of allowAll) expect(e.RuleNumber as number).toBeGreaterThan(lastDeny);
    // AWS allows 20 rules per direction per address family.
    expect(entries.filter((e) => e.CidrBlock !== undefined).length).toBeLessThanOrEqual(20);
    expect(entries.filter((e) => e.Ipv6CidrBlock !== undefined).length).toBeLessThanOrEqual(20);
  });

  it('REQ-SEC-012 Q-701 AC3 the channel NACL admits only return traffic and ICMP fragmentation-needed', () => {
    const resources = synthEnvironment(name).templates.network.toJSON().Resources as Resources;
    const aclId = aclOf(resources, subnetIds(resources, 'channel')[0] ?? '');
    expect(aclId).toBeDefined();
    const ingress = Object.values(resources)
      .filter((r) => r.Type === 'AWS::EC2::NetworkAclEntry')
      .map((r) => r.Properties ?? {})
      .filter((p) => refOf(p.NetworkAclId) === aclId && p.Egress !== true);
    const allows = ingress
      .filter((e) => e.RuleAction === 'allow')
      .map((e) => ({
        cidr: e.CidrBlock ?? e.Ipv6CidrBlock,
        protocol: e.Protocol,
        ports: e.PortRange,
        icmp: e.Icmp,
      }));
    // NACLs are stateless: without these, every channel connection and DNS answer is dropped.
    expect(allows).toEqual(
      expect.arrayContaining([
        { cidr: '0.0.0.0/0', protocol: 6, ports: { From: 1024, To: 65535 }, icmp: undefined },
        { cidr: '0.0.0.0/0', protocol: 17, ports: { From: 1024, To: 65535 }, icmp: undefined },
        { cidr: '0.0.0.0/0', protocol: 1, ports: undefined, icmp: { Type: 3, Code: 4 } },
      ]),
    );
    expect(allows).toHaveLength(3);
  });

  it('Q-701 the application subnets keep the default NACL and route out through NAT', () => {
    const resources = synthEnvironment(name).templates.network.toJSON().Resources as Resources;
    const app = subnetIds(resources, 'application');
    expect(app).toHaveLength(azCount);
    for (const subnet of app) {
      expect(aclOf(resources, subnet)).toBeUndefined();
      const routes = routesOf(resources, routeTableOf(resources, subnet));
      expect(routes.map((r) => r.Properties?.DestinationCidrBlock)).toEqual(['0.0.0.0/0']);
      expect(routes[0]?.Properties?.NatGatewayId).toBeDefined();
    }
  });

  it('AC4 S3 and DynamoDB gateway endpoints serve the application and channel route tables', () => {
    const { network } = synthEnvironment(name).templates;
    const resources = network.toJSON().Resources as Resources;
    const expected = [
      ...subnetIds(resources, 'application'),
      ...subnetIds(resources, 'channel'),
    ].map((s) => routeTableOf(resources, s));
    const endpoints = Object.values(resources).filter((r) => r.Type === 'AWS::EC2::VPCEndpoint');
    expect(endpoints).toHaveLength(2);
    const services = endpoints.map((e) => JSON.stringify(e.Properties?.ServiceName));
    expect(services.some((s) => s.includes('.s3'))).toBe(true);
    expect(services.some((s) => s.includes('.dynamodb'))).toBe(true);
    for (const endpoint of endpoints) {
      expect(endpoint.Properties?.VpcEndpointType).toBe('Gateway');
      const tables = ((endpoint.Properties?.RouteTableIds ?? []) as unknown[]).map(refOf);
      expect(tables.sort()).toEqual([...expected].sort());
    }
  });

  it('Q-701 security groups: API and migrate reach only RDS Proxy and HTTPS, the proxy admits only them', () => {
    const { network } = synthEnvironment(name).templates;
    const { stacks } = synthEnvironment(name);
    const logical = (sg: { node: { defaultChild?: unknown } }) =>
      stacks.network.getLogicalId(sg.node.defaultChild as never);
    const groups = stacks.network.securityGroups;
    const api = logical(groups.api);
    const migrate = logical(groups.migrate);
    const proxy = logical(groups.rdsProxy);
    const channel = logical(groups.channel);
    network.resourceCountIs('AWS::EC2::SecurityGroup', 4);
    const resources = network.toJSON().Resources as Resources;
    for (const id of [api, migrate]) {
      const egress = resources[id]?.Properties?.SecurityGroupEgress as Record<string, unknown>[];
      expect(egress).toEqual([
        expect.objectContaining({
          CidrIp: '0.0.0.0/0',
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
        }),
      ]);
      network.hasResourceProperties('AWS::EC2::SecurityGroupEgress', {
        GroupId: { 'Fn::GetAtt': [id, 'GroupId'] },
        DestinationSecurityGroupId: { 'Fn::GetAtt': [proxy, 'GroupId'] },
        FromPort: 5432,
        ToPort: 5432,
      });
      network.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        GroupId: { 'Fn::GetAtt': [proxy, 'GroupId'] },
        SourceSecurityGroupId: { 'Fn::GetAtt': [id, 'GroupId'] },
        FromPort: 5432,
        ToPort: 5432,
      });
    }
    expect(resources[proxy]?.Properties?.SecurityGroupIngress).toBeUndefined();
    const ingress = Object.values(resources).filter(
      (r) => r.Type === 'AWS::EC2::SecurityGroupIngress',
    );
    expect(ingress).toHaveLength(2);
    // Channel functions reach partner hosts on any port; the NACL keeps them off internal ranges.
    expect(resources[channel]?.Properties?.SecurityGroupEgress).toEqual([
      expect.objectContaining({ CidrIp: '0.0.0.0/0', IpProtocol: '-1' }),
    ]);
  });
});
