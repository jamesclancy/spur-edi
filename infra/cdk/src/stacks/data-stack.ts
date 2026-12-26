import { Aws, CfnOutput, Duration } from 'aws-cdk-lib';
import { type ISecurityGroup, type IVpc, Port, SecurityGroup } from 'aws-cdk-lib/aws-ec2';
import { type IKey, Key } from 'aws-cdk-lib/aws-kms';
import {
  AuroraPostgresEngineVersion,
  ClusterInstance,
  Credentials,
  DatabaseCluster,
  DatabaseClusterEngine,
  DatabaseProxy,
  DatabaseSecret,
  ParameterGroup,
  ProxyTarget,
} from 'aws-cdk-lib/aws-rds';
import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
import { DATABASE_PORT, SUBNET_GROUPS } from './network-stack.ts';

/** Database roles created by packages/db (docker/postgres/init locally, WP-606 under aws). */
export const DATABASE_ROLES = {
  /** Owns every table; the Aurora master user, used by migrate. */
  owner: 'spur_owner',
  /** The application role: NOBYPASSRLS, used by the API and workers through RDS Proxy. */
  app: 'spur_app',
} as const;

/** The database the migrations run in. */
export const DATABASE_NAME = 'spur';

export interface DataStackProps extends SpurStackProps {
  readonly key: IKey;
  readonly vpc: IVpc;
  readonly proxySecurityGroup: ISecurityGroup;
  readonly migrateSecurityGroup: ISecurityGroup;
}

/** Q-692: the secret names the migrate and API functions look up. */
export function secretNames(envName: string) {
  return {
    owner: `spur/${envName}/db/owner`,
    app: `spur/${envName}/db/app`,
    /** Reserved for channel credentials (`SecretStore`, WP-604). */
    channelPrefix: `spur/${envName}/channels/`,
  };
}

/**
 * The configuration database (section 4): Aurora PostgreSQL Serverless v2 behind RDS Proxy, and
 * its owner and application secrets (Q-692).
 */
export class DataStack extends SpurStack {
  readonly cluster: DatabaseCluster;
  /** The cluster's group: admits only RDS Proxy and migrate (REQ-SEC-011, AC7). */
  readonly databaseSecurityGroup: SecurityGroup;
  readonly proxy: DatabaseProxy;
  readonly ownerSecret: ISecret;
  readonly appSecret: DatabaseSecret;
  /** `arn:...:secret:spur/<env>/channels/*`, for the IAM policies of later stacks. */
  readonly channelSecretArnPattern: string;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const { config, vpc } = props;
    // Referenced by ARN: grants then go into this stack's IAM policies (the key policy trusts
    // the account), never into the key policy, which would make the keys stack name this
    // stack's roles (a dependency cycle).
    const key = Key.fromKeyArn(this, 'EnvironmentKey', props.key.keyArn);
    const names = secretNames(config.envName);
    const removalPolicy = removalPolicyOf(config);
    const applicationSubnets = { subnetGroupName: SUBNET_GROUPS.application };
    const [writerAz, readerAz] = config.availabilityZones;

    // The cluster's group lives here, not in the network stack: RDS Proxy adds its own ingress
    // rule on the cluster's port attribute, which would otherwise make the stacks depend on
    // each other. Rules that touch network groups are parented here too (`remoteRule`).
    this.databaseSecurityGroup = new SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc,
      description: 'Aurora cluster: RDS Proxy and migrate only',
      allowAllOutbound: false,
    });
    // The proxy's rules (ingress here, egress on its group) are added by DatabaseProxy itself.
    const databasePort = Port.tcp(DATABASE_PORT);
    const migrate = props.migrateSecurityGroup;
    this.databaseSecurityGroup.addIngressRule(migrate, databasePort, 'from migrate');
    migrate.addEgressRule(this.databaseSecurityGroup, databasePort, 'Aurora cluster', true);

    const engine = DatabaseClusterEngine.auroraPostgres({
      version: AuroraPostgresEngineVersion.of(config.database.engineVersion, '17'),
    });
    // REQ-SEC-004: the server refuses connections without TLS.
    const parameterGroup = new ParameterGroup(this, 'ClusterParameters', {
      engine,
      description: `spur ${config.envName}: force TLS`,
      parameters: { 'rds.force_ssl': '1' },
    });

    this.cluster = new DatabaseCluster(this, 'Cluster', {
      clusterIdentifier: `spur-${config.envName}-db`,
      engine,
      parameterGroup,
      defaultDatabaseName: DATABASE_NAME,
      port: DATABASE_PORT,
      // Q-692: the master secret is the owner role's; Secrets Manager generates the password.
      credentials: Credentials.fromGeneratedSecret(DATABASE_ROLES.owner, {
        secretName: names.owner,
        encryptionKey: key,
      }),
      storageEncrypted: true,
      storageEncryptionKey: key,
      serverlessV2MinCapacity: config.database.minCapacity,
      serverlessV2MaxCapacity: config.database.maxCapacity,
      // NFR-07: a writer and a reader in different AZs; the reader is the failover target.
      writer: ClusterInstance.serverlessV2('Writer', {
        availabilityZone: writerAz,
        publiclyAccessible: false,
      }),
      readers: [
        ClusterInstance.serverlessV2('Reader', {
          availabilityZone: readerAz,
          publiclyAccessible: false,
          scaleWithWriter: true,
        }),
      ],
      vpc,
      vpcSubnets: applicationSubnets,
      securityGroups: [this.databaseSecurityGroup],
      // NFR-12: point-in-time recovery reaches back as far as the backups.
      backup: { retention: Duration.days(config.database.backupRetentionDays) },
      deletionProtection: config.deletionProtection,
      removalPolicy,
    });
    const ownerSecret = this.cluster.secret;
    if (ownerSecret === undefined) throw new Error('the cluster has no master secret');
    this.ownerSecret = ownerSecret;
    this.ownerSecret.applyRemovalPolicy(removalPolicy);

    // Q-692: the application role's credentials. WP-606 sets the role's password from it.
    this.appSecret = new DatabaseSecret(this, 'AppSecret', {
      username: DATABASE_ROLES.app,
      secretName: names.app,
      encryptionKey: key,
      dbname: DATABASE_NAME,
    });
    this.appSecret.applyRemovalPolicy(removalPolicy);
    this.appSecret.attach(this.cluster);

    // RDS Proxy authenticates clients with the application secret only, and requires TLS.
    this.proxy = new DatabaseProxy(this, 'Proxy', {
      dbProxyName: `spur-${config.envName}-db-proxy`,
      proxyTarget: ProxyTarget.fromCluster(this.cluster),
      secrets: [this.appSecret],
      vpc,
      vpcSubnets: applicationSubnets,
      securityGroups: [props.proxySecurityGroup],
      requireTLS: true,
      iamAuth: false,
      debugLogging: false,
    });

    this.channelSecretArnPattern = `arn:${Aws.PARTITION}:secretsmanager:${config.region}:${config.account}:secret:${names.channelPrefix}*`;

    const output = (outputId: string, value: string, description: string, exportName: string) =>
      new CfnOutput(this, outputId, {
        value,
        description,
        exportName: `spur-${config.envName}-${exportName}`,
      });
    output('ProxyEndpoint', this.proxy.endpoint, 'RDS Proxy endpoint (TLS)', 'db-proxy-endpoint');
    output(
      'ClusterEndpoint',
      this.cluster.clusterEndpoint.hostname,
      'Aurora writer endpoint (migrate only)',
      'db-cluster-endpoint',
    );
    output(
      'ReaderEndpoint',
      this.cluster.clusterReadEndpoint.hostname,
      'Aurora reader endpoint',
      'db-reader-endpoint',
    );
    output('OwnerSecretArn', this.ownerSecret.secretArn, names.owner, 'db-owner-secret-arn');
    output('AppSecretArn', this.appSecret.secretArn, names.app, 'db-app-secret-arn');
    output(
      'ChannelSecretArnPattern',
      this.channelSecretArnPattern,
      'Secrets Manager ARN pattern reserved for channel secrets (WP-604)',
      'channel-secret-arn-pattern',
    );
  }
}
