import { CfnOutput, Fn } from 'aws-cdk-lib';
import {
  AclCidr,
  AclTraffic,
  Action,
  CfnEIP,
  GatewayVpcEndpointAwsService,
  IpAddresses,
  NatProvider,
  NetworkAcl,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  TrafficDirection,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';
import { BLOCKED_IPV4, BLOCKED_IPV6, vpcResolverAddress } from '../network/blocked-ranges.ts';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';

/** Subnet group names; later stacks select subnets by these. */
export const SUBNET_GROUPS = {
  public: 'public',
  /** API and `migrate`: they reach RDS Proxy (Q-701 point 2). */
  application: 'application',
  /** `poll-channel` and `job-deliver`: out through NAT only, internal ranges denied. */
  channel: 'channel',
} as const;

/** Aurora PostgreSQL through RDS Proxy (WP-601b). */
export const DATABASE_PORT = 5432;

export interface SpurSecurityGroups {
  readonly api: SecurityGroup;
  readonly migrate: SecurityGroup;
  readonly channel: SecurityGroup;
  /** Placeholder for RDS Proxy (WP-601b): admits only the API and migrate groups. */
  readonly rdsProxy: SecurityGroup;
}

/**
 * One VPC per environment (section 4): public subnets with a NAT gateway and Elastic IP per AZ,
 * application subnets, and channel subnets with the CR-038 network controls (Q-701).
 */
export class NetworkStack extends SpurStack {
  readonly vpc: Vpc;
  readonly elasticIps: readonly CfnEIP[];
  readonly securityGroups: SpurSecurityGroups;
  readonly channelAcl: NetworkAcl;

  constructor(scope: Construct, id: string, props: SpurStackProps) {
    super(scope, id, props);
    const { config } = props;
    const cidrMask = Number(config.vpcCidr.split('/')[1]) + 4;

    // Our own Elastic IPs, so they can be retained: partners allowlist them (REQ-ARC-004).
    this.elasticIps = config.availabilityZones.map((_, i) => {
      const eip = new CfnEIP(this, `NatEip${i + 1}`, { domain: 'vpc' });
      eip.applyRemovalPolicy(removalPolicyOf(config));
      return eip;
    });

    this.vpc = new Vpc(this, 'Vpc', {
      ipAddresses: IpAddresses.cidr(config.vpcCidr),
      availabilityZones: config.availabilityZones,
      natGateways: config.natGateways,
      natGatewayProvider: NatProvider.gateway({
        eipAllocationIds: this.elasticIps.map((eip) => eip.attrAllocationId),
      }),
      natGatewaySubnets: { subnetGroupName: SUBNET_GROUPS.public },
      // No custom-resource function to strip the default group; nothing uses it.
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        {
          name: SUBNET_GROUPS.public,
          subnetType: SubnetType.PUBLIC,
          cidrMask,
          mapPublicIpOnLaunch: false,
        },
        { name: SUBNET_GROUPS.application, subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask },
        { name: SUBNET_GROUPS.channel, subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask },
      ],
    });

    const privateSubnets = [
      { subnetGroupName: SUBNET_GROUPS.application },
      { subnetGroupName: SUBNET_GROUPS.channel },
    ];
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: GatewayVpcEndpointAwsService.S3,
      subnets: privateSubnets,
    });
    this.vpc.addGatewayEndpoint('DynamoDbEndpoint', {
      service: GatewayVpcEndpointAwsService.DYNAMODB,
      subnets: privateSubnets,
    });

    this.channelAcl = this.channelNetworkAcl(config.vpcCidr);
    this.securityGroups = this.createSecurityGroups();

    this.elasticIps.forEach((eip, i) => {
      new CfnOutput(this, `NatElasticIp${i + 1}`, {
        value: eip.ref,
        description: `NAT Elastic IP in ${config.availabilityZones[i]} (REQ-ARC-004)`,
        exportName: `spur-${config.envName}-nat-eip-${i + 1}`,
      });
    });
    new CfnOutput(this, 'EgressAddresses', {
      value: Fn.join(
        ',',
        this.elasticIps.map((eip) => eip.ref),
      ),
      description: 'Fixed source addresses of channel traffic, for SPUR_EGRESS_ADDRESSES',
      exportName: `spur-${config.envName}-egress-addresses`,
    });
  }

  /**
   * REQ-SEC-012 at the network layer (CR-038 option 3, Q-701 point 1): outbound traffic from the
   * channel subnets may reach the VPC resolver on port 53 and public addresses, never the VPC
   * CIDR or a private or special-purpose range. Network ACLs are stateless, so return traffic
   * is admitted on the ephemeral ports.
   *
   * AWS does not apply network ACLs to traffic to Amazon DNS or the instance metadata service,
   * so the resolver rule only states the intent, and the 169.254.0.0/16 and fc00::/7 denies do
   * not block the metadata service. The real control there is that Lambda has no metadata
   * service and no EC2 instance or task runs in these subnets (Q-701 point 3, AC11).
   */
  private channelNetworkAcl(vpcCidr: string): NetworkAcl {
    const acl = new NetworkAcl(this, 'ChannelAcl', {
      vpc: this.vpc,
      subnetSelection: { subnetGroupName: SUBNET_GROUPS.channel },
    });
    const egress = TrafficDirection.EGRESS;
    const resolver = AclCidr.ipv4(vpcResolverAddress(vpcCidr));
    acl.addEntry('ResolverUdp', {
      ruleNumber: 100,
      cidr: resolver,
      traffic: AclTraffic.udpPort(53),
      direction: egress,
      ruleAction: Action.ALLOW,
    });
    acl.addEntry('ResolverTcp', {
      ruleNumber: 101,
      cidr: resolver,
      traffic: AclTraffic.tcpPort(53),
      direction: egress,
      ruleAction: Action.ALLOW,
    });
    [vpcCidr, ...BLOCKED_IPV4].forEach((cidr, i) => {
      acl.addEntry(`DenyIpv4${i}`, {
        ruleNumber: 110 + i,
        cidr: AclCidr.ipv4(cidr),
        traffic: AclTraffic.allTraffic(),
        direction: egress,
        ruleAction: Action.DENY,
      });
    });
    BLOCKED_IPV6.forEach((cidr, i) => {
      acl.addEntry(`DenyIpv6${i}`, {
        ruleNumber: 200 + i,
        cidr: AclCidr.ipv6(cidr),
        traffic: AclTraffic.allTraffic(),
        direction: egress,
        ruleAction: Action.DENY,
      });
    });
    acl.addEntry('AllowPublicIpv4', {
      ruleNumber: 900,
      cidr: AclCidr.anyIpv4(),
      traffic: AclTraffic.allTraffic(),
      direction: egress,
      ruleAction: Action.ALLOW,
    });
    acl.addEntry('AllowPublicIpv6', {
      ruleNumber: 901,
      cidr: AclCidr.anyIpv6(),
      traffic: AclTraffic.allTraffic(),
      direction: egress,
      ruleAction: Action.ALLOW,
    });
    acl.addEntry('ReturnTcp', {
      ruleNumber: 100,
      cidr: AclCidr.anyIpv4(),
      traffic: AclTraffic.tcpPortRange(1024, 65535),
      direction: TrafficDirection.INGRESS,
      ruleAction: Action.ALLOW,
    });
    acl.addEntry('ReturnUdp', {
      ruleNumber: 101,
      cidr: AclCidr.anyIpv4(),
      traffic: AclTraffic.udpPortRange(1024, 65535),
      direction: TrafficDirection.INGRESS,
      ruleAction: Action.ALLOW,
    });
    // Path MTU discovery: routers answer an oversized packet with ICMP type 3 code 4.
    acl.addEntry('FragmentationNeeded', {
      ruleNumber: 102,
      cidr: AclCidr.anyIpv4(),
      traffic: AclTraffic.icmp({ type: 3, code: 4 }),
      direction: TrafficDirection.INGRESS,
      ruleAction: Action.ALLOW,
    });
    return acl;
  }

  /** Q-701 point 2: the API and migrate reach RDS Proxy and HTTPS only. */
  private createSecurityGroups(): SpurSecurityGroups {
    const group = (id: string, description: string, allowAllOutbound: boolean) =>
      new SecurityGroup(this, id, { vpc: this.vpc, description, allowAllOutbound });
    const api = group('ApiSecurityGroup', 'api function', false);
    const migrate = group('MigrateSecurityGroup', 'migrate function', false);
    const rdsProxy = group('RdsProxySecurityGroup', 'RDS Proxy (WP-601b)', false);
    // Partner hosts listen on many ports (sftp, ftp data, smtp, imap, https); the channel
    // NACL keeps this traffic off internal ranges.
    const channel = group('ChannelSecurityGroup', 'poll-channel and job-deliver', true);
    for (const client of [api, migrate]) {
      client.addEgressRule(Peer.anyIpv4(), Port.tcp(443), 'HTTPS to AWS and identity endpoints');
      client.addEgressRule(rdsProxy, Port.tcp(DATABASE_PORT), 'RDS Proxy');
      rdsProxy.addIngressRule(client, Port.tcp(DATABASE_PORT), 'from api or migrate');
    }
    return { api, migrate, channel, rdsProxy };
  }
}
