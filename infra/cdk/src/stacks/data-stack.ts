import { Aws, CfnOutput, Duration } from 'aws-cdk-lib';
import { type ISecurityGroup, type IVpc, Port, SecurityGroup } from 'aws-cdk-lib/aws-ec2';
import { Effect, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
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
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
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
    /** Alert webhook URLs (`alert/` refs, Q-806): the API writes, the indexer reads. */
    alertPrefix: `spur/${envName}/alerts/`,
    /** Event webhook URLs and signing secrets (`webhook/` refs, CR-092): the API writes. */
    webhookPrefix: `spur/${envName}/webhooks/`,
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
  readonly ownerSecret: DatabaseSecret;
  readonly appSecret: DatabaseSecret;
  /** `arn:...:secret:spur/<env>/channels/*`, for the IAM policies of later stacks. */
  readonly channelSecretArnPattern: string;
  /** `arn:...:secret:spur/<env>/alerts/*` (Q-806). */
  readonly alertSecretArnPattern: string;
  /** `arn:...:secret:spur/<env>/webhooks/*` (CR-092). */
  readonly webhookSecretArnPattern: string;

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

    // Q-692: the owner role's credentials, the cluster's master secret. Created here rather than
    // by the cluster, so the secret itself (not only its attachment) takes the removal policy.
    this.ownerSecret = new DatabaseSecret(this, 'OwnerSecret', {
      username: DATABASE_ROLES.owner,
      secretName: names.owner,
      encryptionKey: key,
      dbname: DATABASE_NAME,
    });
    this.ownerSecret.applyRemovalPolicy(removalPolicy);

    this.cluster = new DatabaseCluster(this, 'Cluster', {
      clusterIdentifier: `spur-${config.envName}-db`,
      engine,
      parameterGroup,
      defaultDatabaseName: DATABASE_NAME,
      port: DATABASE_PORT,
      credentials: Credentials.fromSecret(this.ownerSecret),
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
    // Q-692: the application role's credentials. WP-606 sets the role's password from it.
    this.appSecret = new DatabaseSecret(this, 'AppSecret', {
      username: DATABASE_ROLES.app,
      secretName: names.app,
      encryptionKey: key,
      dbname: DATABASE_NAME,
    });
    this.appSecret.applyRemovalPolicy(removalPolicy);
    this.appSecret.attach(this.cluster);

    // RDS Proxy authenticates clients with the application secret only, and requires TLS. The
    // proxy is given the secret by ARN, without its key, so CDK adds no unconditioned
    // kms:Decrypt on the environment key; the role may decrypt only through Secrets Manager and
    // only for this secret (REQ-SEC-011).
    const proxyRole = new Role(this, 'ProxyRole', {
      assumedBy: new ServicePrincipal('rds.amazonaws.com'),
      description: 'RDS Proxy: reads the application secret',
    });
    proxyRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['kms:Decrypt'],
        resources: [key.keyArn],
        conditions: {
          StringEquals: {
            'kms:ViaService': `secretsmanager.${config.region}.amazonaws.com`,
            'kms:EncryptionContext:SecretARN': this.appSecret.secretArn,
          },
        },
      }),
    );
    this.proxy = new DatabaseProxy(this, 'Proxy', {
      dbProxyName: `spur-${config.envName}-db-proxy`,
      proxyTarget: ProxyTarget.fromCluster(this.cluster),
      role: proxyRole,
      secrets: [Secret.fromSecretCompleteArn(this, 'AppSecretForProxy', this.appSecret.secretArn)],
      vpc,
      vpcSubnets: applicationSubnets,
      securityGroups: [props.proxySecurityGroup],
      requireTLS: true,
      iamAuth: false,
      debugLogging: false,
    });

    this.channelSecretArnPattern = `arn:${Aws.PARTITION}:secretsmanager:${config.region}:${config.account}:secret:${names.channelPrefix}*`;
    this.alertSecretArnPattern = `arn:${Aws.PARTITION}:secretsmanager:${config.region}:${config.account}:secret:${names.alertPrefix}*`;
    this.webhookSecretArnPattern = `arn:${Aws.PARTITION}:secretsmanager:${config.region}:${config.account}:secret:${names.webhookPrefix}*`;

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
