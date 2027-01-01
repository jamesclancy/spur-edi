import { Aws, CfnOutput, Duration } from 'aws-cdk-lib';
import type { ITable } from 'aws-cdk-lib/aws-dynamodb';
import { CfnEIP, type IVpc, Peer, Port, SecurityGroup } from 'aws-cdk-lib/aws-ec2';
import { Match, Rule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import {
  Effect,
  type IGrantable,
  Policy,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import { SqsDestination } from 'aws-cdk-lib/aws-lambda-destinations';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import { CfnReceiptRule, CfnReceiptRuleSet } from 'aws-cdk-lib/aws-ses';
import { CfnServer } from 'aws-cdk-lib/aws-transfer';
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import type { EnvironmentConfig } from '../config/index.ts';
import { SpurFunction } from '../constructs/spur-function.ts';
import type { FunctionCodeFactory, FunctionEntry } from '../functions/bundle.ts';
import { inboundEventsDlqName, removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
import {
  DLQ_RETENTION,
  encryptedQueue,
  grantKey,
  grantSend,
  grantTable,
  type KeyRef,
} from './grants.ts';
import { SUBNET_GROUPS } from './network-stack.ts';
import type { WorkersStack } from './workers-stack.ts';

/** The entry of `job-ingest` (Q-691), relative to the repository root. */
export const RECEIVE_EVENT_ENTRY: FunctionEntry = {
  path: 'apps/worker/src/lambda/receive-event.ts',
  scriptSandbox: true,
  compiles: false,
};

/** Lambda's own retries of a failed asynchronous invocation, before the on-failure queue. */
export const RECEIVE_RETRY_ATTEMPTS = 2;
/** How long an event may wait for an attempt before it goes to the on-failure queue. */
export const RECEIVE_MAX_EVENT_AGE = Duration.hours(6);

/** The inbox keys of section 7, as an EventBridge wildcard (WP-602c deliverable 3). */
export const INBOX_KEY_WILDCARD = 't/*/inbox/*';

/** The Transfer Family AS2 events `job-ingest` handles (Q-134, Q-053). */
export const AS2_DETAIL_TYPES = [
  'AS2 Payload Receive Completed',
  'AS2 MDN Receive Completed',
  'AS2 MDN Receive Failed',
  'AS2 Payload Send Failed',
] as const;

/** Transfer Family's ports: SFTP, and AS2 over HTTP. */
export const TRANSFER_PORTS = { SFTP: 22, AS2: 5080 } as const;

/** What `job-ingest` reads in the payload bucket, below `t/<tenantId>/` (Q-768). */
export const JOB_INGEST_READS = ['inbox', 'config', 'in', 'archive'] as const;
/** What `job-ingest` writes: the received copy and, for channels with `archive`, the archive. */
export const JOB_INGEST_WRITES = ['in', 'archive'] as const;

/** The SES receipt rule set of the environment. */
export const sesRuleSetName = (env: string): string => `spur-${env}-inbound`;

export interface InboundStackProps extends SpurStackProps {
  readonly key: IKey;
  readonly vpc: IVpc;
  readonly payloadBucket: IBucket;
  readonly trackingTable: ITable;
  readonly workers: WorkersStack;
  readonly functionCode: FunctionCodeFactory;
}

/**
 * The pushed-file edge (WP-602c, section 4 "Inbound edge"): the `job-ingest` function outside
 * the VPC with its EventBridge rules for inbox objects and AS2 events, one Transfer Family server
 * for SFTP and AS2 when the config has one (WP-844), and the SES receipt rule set that stores mail
 * in `ses-in` inboxes.
 */
export class InboundStack extends SpurStack {
  readonly jobIngest: SpurFunction;
  /** WP-844: absent when the config has no `inbound.transfer`. */
  readonly transferServer: CfnServer | undefined;
  /** Transfer Family's role for users' and agreements' home directories in the inbox. */
  readonly transferAccessRole: Role | undefined;
  private readonly keyRef: KeyRef;
  private readonly bucketArn: string;

  constructor(scope: Construct, id: string, props: InboundStackProps) {
    super(scope, id, props);
    const { config } = props;
    const env = config.envName;
    this.keyRef = { keyArn: props.key.keyArn, region: this.region };
    this.bucketArn = props.payloadBucket.bucketArn;

    // job-ingest: invoked asynchronously by EventBridge, failures to its own queue (Q-691).
    const dlq = encryptedQueue(this, 'JobIngestDlq', this.keyRef.keyArn, {
      queueName: `spur-${env}-job-ingest-dlq`,
      retentionPeriod: DLQ_RETENTION,
    });
    this.jobIngest = new SpurFunction(this, 'JobIngest', {
      config,
      name: 'job-ingest',
      description: 'Receives pushed files and AS2 MDN events (Q-691)',
      entry: RECEIVE_EVENT_ENTRY,
      code: props.functionCode,
      size: config.functions.jobIngest,
      environment: props.workers.adapterEnvironment,
    });
    const fn = this.jobIngest.function;
    fn.configureAsyncInvoke({
      retryAttempts: RECEIVE_RETRY_ATTEMPTS,
      maxEventAge: RECEIVE_MAX_EVENT_AGE,
      onFailure: new SqsDestination(dlq),
    });
    const role = this.jobIngest.role;
    this.grantObjects(role, ['s3:GetObject'], JOB_INGEST_READS);
    this.grantObjects(role, ['s3:PutObject', 's3:PutObjectTagging'], JOB_INGEST_WRITES);
    grantTable(role, props.trackingTable.tableArn, 'all');
    grantSend(role, props.workers.queues.process);
    // CR-044: a pushed file above the Lambda cap has its process job sent to `large`.
    grantSend(role, props.workers.largeQueue);
    // Sending to the process queue and the DLQ, reading and writing objects, reading the table.
    grantKey(role, this.keyRef, { decrypt: ['s3', 'sqs', 'dynamodb'], generate: ['s3', 'sqs'] });

    // Events EventBridge could not deliver after its retries (24 hours) land here, alarmed
    // (WP-605). The key policy lets EventBridge encrypt to this queue only.
    const eventsDlq = encryptedQueue(this, 'InboundEventsDlq', this.keyRef.keyArn, {
      queueName: inboundEventsDlqName(env),
      retentionPeriod: DLQ_RETENTION,
    });
    const target = () => new LambdaFunction(fn, { deadLetterQueue: eventsDlq });

    // Inbox objects through EventBridge: a key segment after the tenant id cannot be filtered by
    // a plain S3 notification (deliverable 3).
    new Rule(this, 'InboxObjectCreated', {
      ruleName: `spur-${env}-inbox-object-created`,
      description: 'Inbox objects (t/*/inbox/*) to job-ingest',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: {
          bucket: { name: [props.payloadBucket.bucketName] },
          object: { key: Match.wildcard(INBOX_KEY_WILDCARD) },
        },
      },
      targets: [target()],
    });

    // WP-844: without a Transfer Family server there are no AS2 events and no Transfer resources.
    const transferConfig = config.inbound.transfer;
    if (transferConfig === undefined) {
      this.transferServer = undefined;
      this.transferAccessRole = undefined;
    } else {
      new Rule(this, 'TransferAs2Events', {
        ruleName: `spur-${env}-transfer-as2-events`,
        description: 'Transfer Family AS2 payload, MDN and send-failure events to job-ingest',
        eventPattern: { source: ['aws.transfer'], detailType: [...AS2_DETAIL_TYPES] },
        targets: [target()],
      });
      const transfer = this.createTransferServer(props, transferConfig);
      this.transferServer = transfer.server;
      this.transferAccessRole = transfer.accessRole;
    }
    const ruleSetName = this.createMailRuleSet(props);
    this.addOutputs(ruleSetName);
  }

  /** `actions` on the `t/<tenantId>/<folder>/` objects of the payload bucket, for each folder. */
  private grantObjects(grantee: IGrantable, actions: string[], folders: readonly string[]): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions,
        resources: folders.map((folder) => `${this.bucketArn}/t/*/${folder}/*`),
      }),
    );
  }

  /** Transfer Family assumes the role only for this account's servers, users and agreements. */
  private transferPrincipal(): ServicePrincipal {
    return new ServicePrincipal('transfer.amazonaws.com', {
      conditions: {
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: {
          'aws:SourceArn': `arn:${Aws.PARTITION}:transfer:${this.region}:${this.account}:*`,
        },
      },
    });
  }

  /**
   * One server for SFTP and AS2 (deliverable 4). Users, agreements, profiles and connectors are
   * tenant configuration (REQ-CH-010), not created here; each user or agreement uses the access
   * role with its own home or base directory below its channel's inbox.
   */
  private createTransferServer(
    props: InboundStackProps,
    transfer: NonNullable<EnvironmentConfig['inbound']['transfer']>,
  ): {
    server: CfnServer;
    accessRole: Role;
  } {
    const { config } = props;
    const env = config.envName;
    const securityGroup = new SecurityGroup(this, 'TransferSecurityGroup', {
      vpc: props.vpc,
      description: `spur ${env}: Transfer Family endpoint (SFTP, AS2)`,
      allowAllOutbound: false,
    });
    for (const cidr of transfer.ingressCidrs) {
      const peer = cidr.includes(':') ? Peer.ipv6(cidr) : Peer.ipv4(cidr);
      for (const protocol of transfer.protocols) {
        securityGroup.addIngressRule(peer, Port.tcp(TRANSFER_PORTS[protocol]), protocol);
      }
    }
    const internetFacing = transfer.endpoint === 'internet-facing';
    const subnetIds = props.vpc.selectSubnets({
      subnetGroupName: internetFacing ? SUBNET_GROUPS.public : SUBNET_GROUPS.application,
    }).subnetIds;
    // Own Elastic IPs, retained like the NAT addresses: partners allowlist them.
    const addresses = internetFacing
      ? subnetIds.map((_, i) => {
          const eip = new CfnEIP(this, `TransferEip${i + 1}`, { domain: 'vpc' });
          eip.applyRemovalPolicy(removalPolicyOf(config));
          return eip.attrAllocationId;
        })
      : undefined;

    const loggingRole = new Role(this, 'TransferLoggingRole', {
      roleName: `spur-${env}-transfer-logging`,
      description: `spur-${env}: Transfer Family server logging`,
      assumedBy: this.transferPrincipal(),
    });
    const accessRole = new Role(this, 'TransferAccessRole', {
      roleName: `spur-${env}-transfer-access`,
      description: `spur-${env}: Transfer Family users' and agreements' inbox directories`,
      assumedBy: this.transferPrincipal(),
    });
    const server = new CfnServer(this, 'TransferServer', {
      domain: 'S3',
      protocols: [...transfer.protocols],
      endpointType: 'VPC',
      endpointDetails: {
        vpcId: props.vpc.vpcId,
        subnetIds,
        securityGroupIds: [securityGroup.securityGroupId],
        ...(addresses === undefined ? {} : { addressAllocationIds: addresses }),
      },
      identityProviderType: 'SERVICE_MANAGED',
      securityPolicyName: transfer.securityPolicy,
      loggingRole: loggingRole.roleArn,
      ...(transfer.protocols.includes('AS2')
        ? { protocolDetails: { as2Transports: ['HTTP'] } }
        : {}),
    });

    // The server's own log group only; attached after the server exists, as its id names it.
    const logGroup = `arn:${Aws.PARTITION}:logs:${this.region}:${this.account}:log-group:/aws/transfer/${server.attrServerId}`;
    new Policy(this, 'TransferLoggingPolicy', {
      roles: [loggingRole],
      statements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            'logs:CreateLogGroup',
            'logs:CreateLogStream',
            'logs:DescribeLogStreams',
            'logs:PutLogEvents',
          ],
          resources: [logGroup, `${logGroup}:log-stream:*`],
        }),
      ],
    });

    // Inbox directories only (REQ-SEC-011): list, read, write and replace inbox objects. Each
    // user's logical home directory, or agreement's base directory, narrows it to one channel.
    accessRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:ListBucket'],
        resources: [this.bucketArn],
        conditions: { StringLike: { 's3:prefix': [INBOX_KEY_WILDCARD] } },
      }),
    );
    accessRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetBucketLocation'],
        resources: [this.bucketArn],
      }),
    );
    this.grantObjects(accessRole, ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], ['inbox']);
    grantKey(accessRole, this.keyRef, { decrypt: ['s3'], generate: ['s3'] });
    return { server, accessRole };
  }

  /**
   * The SES receipt rule set (deliverable 6): one rule per configured mailbox, which stores the
   * raw message in its `ses-in` channel's inbox prefix (Q-766). The bucket's default SSE-KMS
   * with the environment key encrypts it (Q-767). Inactive unless the config activates it.
   */
  private createMailRuleSet(props: InboundStackProps): string {
    const { config } = props;
    const env = config.envName;
    const ses = config.inbound.ses;
    const name = sesRuleSetName(env);
    const ruleSet = new CfnReceiptRuleSet(this, 'MailRuleSet', { ruleSetName: name });

    if (ses.mailboxes.length > 0) {
      const role = new Role(this, 'SesInboundRole', {
        roleName: `spur-${env}-ses-inbound`,
        description: `spur-${env}: SES stores received mail in ses-in inboxes`,
        assumedBy: new ServicePrincipal('ses.amazonaws.com', {
          conditions: {
            StringEquals: { 'aws:SourceAccount': this.account },
            ArnLike: {
              'aws:SourceArn': `arn:${Aws.PARTITION}:ses:${this.region}:${this.account}:receipt-rule-set/${name}:receipt-rule/*`,
            },
          },
        }),
      });
      role.addToPrincipalPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ['s3:PutObject'],
          resources: ses.mailboxes.map(
            (m) => `${this.bucketArn}/t/${m.tenantId}/inbox/${m.channelId}/*`,
          ),
        }),
      );
      grantKey(role, this.keyRef, { decrypt: ['s3'], generate: ['s3'] });

      let after: string | undefined;
      for (const mailbox of ses.mailboxes) {
        const rule = new CfnReceiptRule(this, `Mailbox-${mailbox.channelId}`, {
          ruleSetName: ruleSet.ref,
          ...(after === undefined ? {} : { after }),
          rule: {
            name: `ses-in-${mailbox.channelId}`,
            enabled: true,
            recipients: [mailbox.recipient],
            scanEnabled: true,
            tlsPolicy: 'Require',
            actions: [
              {
                s3Action: {
                  bucketName: props.payloadBucket.bucketName,
                  objectKeyPrefix: `t/${mailbox.tenantId}/inbox/${mailbox.channelId}/`,
                  iamRoleArn: role.roleArn,
                },
              },
            ],
          },
        });
        // SES checks it can write when the rule is created.
        rule.node.addDependency(role);
        after = rule.ref;
      }
    }

    if (ses.active) {
      // Only one rule set per region is active; CloudFormation has no property for it.
      const activateRole = new Role(this, 'SesActivateRole', {
        roleName: `spur-${env}-ses-activate`,
        description: `spur-${env}: activates the SES receipt rule set`,
        assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      });
      const call = (parameters: Record<string, string>) => ({
        service: 'SES',
        action: 'setActiveReceiptRuleSet',
        parameters,
        physicalResourceId: PhysicalResourceId.of(name),
      });
      const activate = new AwsCustomResource(this, 'ActivateMailRuleSet', {
        onCreate: call({ RuleSetName: name }),
        onUpdate: call({ RuleSetName: name }),
        // Without a name, SetActiveReceiptRuleSet deactivates the active set: this one.
        onDelete: call({}),
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ['ses:SetActiveReceiptRuleSet'],
            resources: ['*'],
          }),
        ]),
        role: activateRole,
        installLatestAwsSdk: false,
        logGroup: new LogGroup(this, 'ActivateMailRuleSetLogs', {
          retention: config.logRetentionDays as RetentionDays,
          removalPolicy: removalPolicyOf(config),
        }),
      });
      activate.node.addDependency(ruleSet);
    }
    return name;
  }

  private addOutputs(ruleSetName: string): void {
    const env = this.config.envName;
    const output = (id: string, value: string, description: string, name: string) =>
      new CfnOutput(this, id, { value, description, exportName: `spur-${env}-${name}` });
    if (this.transferServer !== undefined && this.transferAccessRole !== undefined) {
      const serverId = this.transferServer.attrServerId;
      output('TransferServerId', serverId, 'Transfer Family server id', 'transfer-server-id');
      output(
        'TransferServerEndpoint',
        `${serverId}.server.transfer.${this.region}.amazonaws.com`,
        'Transfer Family server endpoint',
        'transfer-server-endpoint',
      );
      output(
        'TransferAccessRoleArn',
        this.transferAccessRole.roleArn,
        "Role for Transfer Family users' and agreements' inbox directories",
        'transfer-access-role-arn',
      );
    }
    output('SesRuleSetName', ruleSetName, 'SES receipt rule set', 'ses-rule-set-name');
    output(
      'JobIngestFunctionName',
      this.jobIngest.function.functionName,
      'job-ingest function name',
      'job-ingest-function-name',
    );
  }
}
