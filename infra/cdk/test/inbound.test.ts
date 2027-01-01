import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { afterAll, describe, expect, it } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT, type SpurStacks } from '../src/app.ts';
import {
  ENVIRONMENTS,
  loadEnvironmentConfig,
  parseEnvironmentConfig,
} from '../src/config/index.ts';
import { TRANSFER_SECURITY_POLICIES } from '../src/config/schema.ts';
import { AS2_DETAIL_TYPES, INBOX_KEY_WILDCARD } from '../src/stacks/inbound-stack.ts';
import {
  identityStatements,
  type PolicyStatementJson,
  wildcardActions,
  wildcardResourceViolations,
} from './iam.ts';
import {
  DUMMY_ACCOUNTS,
  ENVIRONMENT_NAMES,
  stubFunctionCode,
  stubTaskImage,
  stubWebCode,
  synthEnvironment,
} from './synth.ts';

type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: string[] };

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function resources(template: Template, type: string): [string, Resource][] {
  return Object.entries(template.findResources(type) as Record<string, Resource>);
}

/** Cross-stack values by what they name, so statements read as text. */
const IMPORTS: [RegExp, string][] = [
  [/^spur-\w+-storage:.*PayloadBucket.*Arn/, '<bucket-arn>'],
  [/^spur-\w+-storage:.*PayloadBucket/, '<bucket>'],
  [/^spur-\w+-keys:.*Key.*Arn/, '<key-arn>'],
  [/^spur-\w+-tracking:.*Arn/, '<table-arn>'],
  [/^spur-\w+-workers:.*ProcessQueue.*Arn/, '<process-queue-arn>'],
  [/^spur-\w+-workers:.*LargeQueue.*Arn/, '<large-queue-arn>'],
];

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(text).join(' ');
  const v = value as Record<string, unknown>;
  const join = v['Fn::Join'] as [string, unknown[]] | undefined;
  if (join !== undefined) return join[1].map(text).join(join[0]);
  const imported = v['Fn::ImportValue'];
  if (typeof imported === 'string') {
    const found = IMPORTS.find(([pattern]) => pattern.test(imported));
    if (found === undefined) throw new Error(`unnamed import ${imported}`);
    return found[1];
  }
  const att = v['Fn::GetAtt'] as [string, string] | undefined;
  if (att !== undefined) return `<${att[0].replace(/[0-9A-F]{8}$/, '')}.${att[1]}>`;
  if (typeof v.Ref === 'string') return v.Ref === 'AWS::Partition' ? 'aws' : `<${v.Ref}>`;
  throw new Error(`cannot render ${JSON.stringify(value)}`);
}

/** One statement as `actions on resources [if conditions]`. */
function describeStatement(s: PolicyStatementJson): string {
  const actions = asArray(s.Action).join(',');
  const on = asArray(s.Resource as unknown[])
    .map(text)
    .join(' ');
  const condition = s.Condition === undefined ? '' : ` if ${JSON.stringify(s.Condition)}`;
  return `${s.Effect} ${actions} on ${on}${condition}`;
}

/** Every statement of the policies attached to the role with this name. */
function roleGrants(template: Template, roleName: string): string[] {
  const role = resources(template, 'AWS::IAM::Role').find(
    ([, r]) => r.Properties.RoleName === roleName,
  );
  if (role === undefined) throw new Error(`no role ${roleName}`);
  return identityStatements(template)
    .filter(({ id }) => {
      const policy = template.toJSON().Resources[id] as Resource;
      return id === role[0] || JSON.stringify(policy.Properties.Roles).includes(`"${role[0]}"`);
    })
    .map(({ statement }) => describeStatement(statement));
}

function trustOf(template: Template, roleName: string): string {
  const role = resources(template, 'AWS::IAM::Role').find(
    ([, r]) => r.Properties.RoleName === roleName,
  ) as [string, Resource];
  return JSON.stringify(role[1].Properties.AssumeRolePolicyDocument);
}

const VIA = (...services: string[]) =>
  JSON.stringify({
    StringEquals: { 'kms:ViaService': services.map((s) => `${s}.us-east-1.amazonaws.com`) },
  });

describe.each(ENVIRONMENT_NAMES)('inbound stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  // WP-844: the committed test config has no Transfer Family server; staging and prod have one.
  const transferOn = config.inbound.transfer !== undefined;
  const transferConfig = () => {
    if (config.inbound.transfer === undefined) throw new Error('no transfer block');
    return config.inbound.transfer;
  };
  const ruleCount = transferOn ? 2 : 1;
  const template = () => synthEnvironment(env).templates.inbound;
  const jobIngest = () => {
    const found = resources(template(), 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === `spur-${env}-job-ingest`,
    );
    if (found === undefined) throw new Error('no job-ingest');
    return found;
  };
  const dlqId = () => {
    const found = resources(template(), 'AWS::SQS::Queue').find(
      ([, q]) => q.Properties.QueueName === `spur-${env}-job-ingest-dlq`,
    );
    if (found === undefined) throw new Error('no DLQ');
    return found[0];
  };

  it('section 4 Q-691 WP-602c AC5 job-ingest has no VPC configuration and an async on-failure SQS destination', () => {
    const [id, fn] = jobIngest();
    expect(fn.Properties.VpcConfig).toBeUndefined();
    expect(fn.Properties.Runtime).toBe('nodejs24.x');
    expect(fn.Properties.Architectures).toEqual(['arm64']);
    template().hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: { Ref: id },
      MaximumRetryAttempts: 2,
      DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': [dlqId(), 'Arn'] } } },
    });
    const dlq = template().toJSON().Resources[dlqId()] as Resource;
    expect(JSON.stringify(dlq.Properties.KmsMasterKeyId)).toContain(`spur-${env}-keys`);
    expect(dlq.Properties.MessageRetentionPeriod).toBe(14 * 24 * 3600);
  });

  it('REQ-SEC-011 Q-704 Q-768 WP-602c AC5 job-ingest reads only inbox, config and its own objects, and writes only in/ and archive/', () => {
    expect(roleGrants(template(), `spur-${env}-job-ingest`).sort()).toEqual(
      [
        `Allow logs:CreateLogStream,logs:PutLogEvents on <JobIngestLogs.Arn>`,
        'Allow sqs:SendMessage,sqs:GetQueueAttributes,sqs:GetQueueUrl on <JobIngestDlq.Arn>',
        'Allow s3:GetObject on <bucket-arn>/t/*/inbox/* <bucket-arn>/t/*/config/* <bucket-arn>/t/*/in/* <bucket-arn>/t/*/archive/*',
        'Allow s3:PutObject,s3:PutObjectTagging on <bucket-arn>/t/*/in/* <bucket-arn>/t/*/archive/*',
        'Allow dynamodb:GetItem,dynamodb:PutItem,dynamodb:UpdateItem,dynamodb:DeleteItem,dynamodb:BatchWriteItem,dynamodb:ConditionCheckItem,dynamodb:Query on <table-arn>',
        'Allow dynamodb:Query on <table-arn>/index/*',
        'Allow sqs:SendMessage,sqs:GetQueueAttributes,sqs:GetQueueUrl on <process-queue-arn>',
        // CR-044, WP-709b: a pushed file above the Lambda cap has its process job on `large`.
        'Allow sqs:SendMessage,sqs:GetQueueAttributes,sqs:GetQueueUrl on <large-queue-arn>',
        `Allow kms:Decrypt on <key-arn> if ${VIA('s3', 'sqs', 'dynamodb')}`,
        `Allow kms:GenerateDataKey on <key-arn> if ${VIA('s3', 'sqs')}`,
        // WP-605: active tracing.
        'Allow xray:PutTraceSegments,xray:PutTelemetryRecords on *',
      ].sort(),
    );
  });

  it('WP-605 WP-844 each rule sends what EventBridge cannot deliver to the inbound events DLQ, which only they may write', () => {
    const t = template();
    const dlq = resources(t, 'AWS::SQS::Queue').find(
      ([, q]) => q.Properties.QueueName === `spur-${env}-inbound-events-dlq`,
    );
    expect(dlq).toBeDefined();
    const [dlqId] = dlq as [string, Resource];
    const rules = resources(t, 'AWS::Events::Rule');
    expect(rules).toHaveLength(ruleCount);
    for (const [, rule] of rules) {
      const targets = rule.Properties.Targets as { DeadLetterConfig?: unknown }[];
      expect(targets.map((x) => x.DeadLetterConfig)).toEqual([
        { Arn: { 'Fn::GetAtt': [dlqId, 'Arn'] } },
      ]);
    }
    const [, policy] = resources(t, 'AWS::SQS::QueuePolicy').find(([, p]) =>
      JSON.stringify(p.Properties.Queues).includes(dlqId),
    ) as [string, Resource];
    const allows = (
      policy.Properties.PolicyDocument as { Statement: Record<string, unknown>[] }
    ).Statement.filter((x) => x.Effect === 'Allow');
    expect(allows).toHaveLength(ruleCount);
    for (const allow of allows) {
      expect(allow.Principal).toEqual({ Service: 'events.amazonaws.com' });
      expect(allow.Action).toBe('sqs:SendMessage');
      expect(JSON.stringify(allow.Condition)).toMatch(/"ArnEquals":\{"aws:SourceArn":/);
    }
  });

  it('Q-134 WP-602c AC6 a rule sends Object Created events for t/*/inbox/* in the payload bucket, and no other key, to job-ingest', () => {
    const [fnId] = jobIngest();
    const rules = resources(template(), 'AWS::Events::Rule');
    const s3Rules = rules.filter(([, r]) =>
      JSON.stringify(r.Properties.EventPattern).includes('aws.s3'),
    );
    expect(s3Rules).toHaveLength(1);
    const [, rule] = s3Rules[0] as [string, Resource];
    const pattern = rule.Properties.EventPattern as Record<string, unknown>;
    expect(pattern.source).toEqual(['aws.s3']);
    expect(pattern['detail-type']).toEqual(['Object Created']);
    const detail = pattern.detail as { bucket: { name: unknown[] }; object: unknown };
    expect(text(detail.bucket.name)).toBe('<bucket>');
    expect(detail.object).toEqual({ key: [{ wildcard: INBOX_KEY_WILDCARD }] });
    expect(INBOX_KEY_WILDCARD).toBe('t/*/inbox/*');
    expect(rule.Properties.Targets).toEqual([
      expect.objectContaining({ Arn: { 'Fn::GetAtt': [fnId, 'Arn'] } }),
    ]);
  });

  it.runIf(transferOn)(
    'Q-134 Q-053 WP-602c AC6 WP-844 AC3 a rule sends the four AS2 detail types from aws.transfer to job-ingest',
    () => {
      const [fnId] = jobIngest();
      const [, rule] = resources(template(), 'AWS::Events::Rule').find(([, r]) =>
        JSON.stringify(r.Properties.EventPattern).includes('aws.transfer'),
      ) as [string, Resource];
      expect(rule.Properties.EventPattern).toEqual({
        source: ['aws.transfer'],
        'detail-type': [...AS2_DETAIL_TYPES],
      });
      expect([...AS2_DETAIL_TYPES].sort()).toEqual([
        'AS2 MDN Receive Completed',
        'AS2 MDN Receive Failed',
        'AS2 Payload Receive Completed',
        'AS2 Payload Send Failed',
      ]);
      expect(rule.Properties.Targets).toEqual([
        expect.objectContaining({ Arn: { 'Fn::GetAtt': [fnId, 'Arn'] } }),
      ]);
      // Each rule may invoke the function, and nothing else may.
      const permissions = resources(template(), 'AWS::Lambda::Permission');
      expect(permissions).toHaveLength(2);
      for (const [, p] of permissions) {
        expect(p.Properties).toMatchObject({ Principal: 'events.amazonaws.com' });
        expect(JSON.stringify(p.Properties.SourceArn)).toContain('Fn::GetAtt');
      }
    },
  );

  it.runIf(transferOn)(
    'REQ-SEC-004 WP-602c AC7 WP-844 AC3 one Transfer Family server offers SFTP and AS2 with a TLS 1.2 or later policy',
    () => {
      const servers = resources(template(), 'AWS::Transfer::Server');
      expect(servers).toHaveLength(1);
      const [, server] = servers[0] as [string, Resource];
      expect(server.Properties).toMatchObject({
        Protocols: ['SFTP', 'AS2'],
        Domain: 'S3',
        EndpointType: 'VPC',
        IdentityProviderType: 'SERVICE_MANAGED',
        SecurityPolicyName: transferConfig().securityPolicy,
        ProtocolDetails: { As2Transports: ['HTTP'] },
      });
      expect(TRANSFER_SECURITY_POLICIES).toContain(server.Properties.SecurityPolicyName);
      for (const policy of TRANSFER_SECURITY_POLICIES) expect(policy).toMatch(/-202[4-9]-\d\d$/);
      const details = server.Properties.EndpointDetails as Record<string, unknown[]>;
      expect(details.SubnetIds).toHaveLength(config.availabilityZones.length);
      for (const subnet of details.SubnetIds ?? []) {
        expect(JSON.stringify(subnet)).toMatch(/publicSubnet/);
      }
      expect(details.AddressAllocationIds).toHaveLength(config.availabilityZones.length);
      // The endpoint admits SFTP and AS2 only, from the configured networks.
      const [, group] = resources(template(), 'AWS::EC2::SecurityGroup')[0] as [string, Resource];
      expect(
        asArray(group.Properties.SecurityGroupIngress as Record<string, unknown>[]).map(
          (rule) => `${rule.CidrIp ?? rule.CidrIpv6}:${rule.FromPort}-${rule.ToPort}`,
        ),
      ).toEqual(transferConfig().ingressCidrs.flatMap((c) => [`${c}:22-22`, `${c}:5080-5080`]));
    },
  );

  it.runIf(transferOn)(
    'REQ-SEC-011 WP-602c AC7 WP-844 AC3 the Transfer Family user and agreement role is limited to the inbox prefix',
    () => {
      expect(roleGrants(template(), `spur-${env}-transfer-access`).sort()).toEqual(
        [
          `Allow s3:ListBucket on <bucket-arn> if ${JSON.stringify({ StringLike: { 's3:prefix': ['t/*/inbox/*'] } })}`,
          'Allow s3:GetBucketLocation on <bucket-arn>',
          'Allow s3:GetObject,s3:PutObject,s3:DeleteObject on <bucket-arn>/t/*/inbox/*',
          `Allow kms:Decrypt on <key-arn> if ${VIA('s3')}`,
          `Allow kms:GenerateDataKey on <key-arn> if ${VIA('s3')}`,
        ].sort(),
      );
      const trust = trustOf(template(), `spur-${env}-transfer-access`);
      expect(trust).toContain('transfer.amazonaws.com');
      expect(trust).toContain('"aws:SourceAccount"');
    },
  );

  it.runIf(transferOn)(
    'REQ-SEC-011 WP-602c AC7 WP-844 AC3 the logging role writes only the server log group',
    () => {
      expect(roleGrants(template(), `spur-${env}-transfer-logging`)).toEqual([
        'Allow logs:CreateLogGroup,logs:CreateLogStream,logs:DescribeLogStreams,logs:PutLogEvents on ' +
          `arn:aws:logs:us-east-1:${DUMMY_ACCOUNTS[env]}:log-group:/aws/transfer/<TransferServer.ServerId> ` +
          `arn:aws:logs:us-east-1:${DUMMY_ACCOUNTS[env]}:log-group:/aws/transfer/<TransferServer.ServerId>:log-stream:*`,
      ]);
      expect(trustOf(template(), `spur-${env}-transfer-logging`)).toContain('"aws:SourceAccount"');
    },
  );

  it('WP-602c AC8 the SES rule set exists and is inactive with the committed config', () => {
    template().hasResourceProperties('AWS::SES::ReceiptRuleSet', {
      RuleSetName: `spur-${env}-inbound`,
    });
    expect(config.inbound.ses.active).toBe(false);
    expect(resources(template(), 'Custom::AWS')).toEqual([]);
  });

  it('REQ-SEC-011 WP-602c AC5 no Resource "*" and every role has a fixed name', () => {
    expect(wildcardResourceViolations(template())).toEqual([]);
    expect(wildcardActions(template())).toEqual([
      'xray:PutTelemetryRecords',
      'xray:PutTraceSegments',
    ]);
    for (const [, role] of resources(template(), 'AWS::IAM::Role')) {
      expect(String(role.Properties.RoleName)).toMatch(new RegExp(`^spur-${env}-`));
    }
  });

  it.runIf(transferOn)(
    'WP-602c deliverable 7 WP-844 AC3 outputs the server id and endpoint and the SES rule set name',
    () => {
      const outputs = template().toJSON().Outputs as Record<string, { Export: { Name: string } }>;
      expect(Object.values(outputs).map((o) => o.Export.Name)).toEqual(
        expect.arrayContaining([
          `spur-${env}-transfer-server-id`,
          `spur-${env}-transfer-server-endpoint`,
          `spur-${env}-ses-rule-set-name`,
        ]),
      );
    },
  );
});

describe('the bucket sends object events to EventBridge (WP-602c AC6)', () => {
  it.each(ENVIRONMENT_NAMES)(
    'Q-134 WP-602c AC6 %s: EventBridge notifications on, with no custom resource',
    (env) => {
      const { storage } = synthEnvironment(env).templates;
      storage.hasResourceProperties('AWS::S3::Bucket', {
        NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
      });
      expect(Object.keys(storage.findResources('Custom::S3BucketNotifications'))).toEqual([]);
      expect(Object.keys(storage.findResources('AWS::Lambda::Function'))).toEqual([]);
    },
  );
});

describe('SES receipt rules from config (WP-602c AC8)', () => {
  const TENANT = '01900000-0000-7000-8000-000000000001';
  const CHANNEL_A = '01900000-0000-7000-8000-0000000000a1';
  const CHANNEL_B = '01900000-0000-7000-8000-0000000000b1';
  const outdirs: string[] = [];
  afterAll(() => {
    for (const dir of outdirs) rmSync(dir, { recursive: true, force: true });
  });

  /** `transfer` patches the staging block onto the test config; absent, there is no server. */
  function synthWith(ses: Record<string, unknown>, transfer?: Record<string, unknown>) {
    const base = structuredClone(ENVIRONMENTS.test) as Record<string, unknown>;
    const staging = structuredClone(ENVIRONMENTS.staging) as {
      inbound: { transfer: Record<string, unknown> };
    };
    const outdir = mkdtempSync(join(tmpdir(), 'b602c-synth-'));
    outdirs.push(outdir);
    const app = new App({ outdir, context: { ...SPUR_APP_CONTEXT } });
    const config = parseEnvironmentConfig({
      ...base,
      account: DUMMY_ACCOUNTS.test,
      inbound: {
        ...(transfer === undefined
          ? {}
          : { transfer: { ...staging.inbound.transfer, ...transfer } }),
        ses,
      },
    });
    const stacks = buildSpurApp(app, config, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    app.synth();
    return stacks;
  }
  const inboundWith = (ses: Record<string, unknown>, transfer?: Record<string, unknown>) =>
    Template.fromStack(synthWith(ses, transfer).inbound);

  const mailboxes = [
    { recipient: 'orders@in.example.com', tenantId: TENANT, channelId: CHANNEL_A },
    { recipient: 'invoices@in.example.com', tenantId: TENANT, channelId: CHANNEL_B },
  ];

  it('WP-602c AC8 each mailbox rule stores mail in its inbox prefix, only for the configured domains, with TLS and scanning', () => {
    const t = inboundWith({ active: false, domains: ['in.example.com'], mailboxes });
    const rules = resources(t, 'AWS::SES::ReceiptRule').map(([, r]) => r.Properties);
    expect(rules).toHaveLength(2);
    expect(rules.map((r) => (r.Rule as { Recipients: string[] }).Recipients)).toEqual([
      ['orders@in.example.com'],
      ['invoices@in.example.com'],
    ]);
    for (const [i, rule] of rules.entries()) {
      const r = rule.Rule as Record<string, unknown>;
      expect(r).toMatchObject({ Enabled: true, ScanEnabled: true, TlsPolicy: 'Require' });
      const [action] = r.Actions as { S3Action: Record<string, unknown> }[];
      const channel = mailboxes[i]?.channelId;
      expect(action?.S3Action.ObjectKeyPrefix).toBe(`t/${TENANT}/inbox/${channel}/`);
      expect(text(action?.S3Action.BucketName)).toBe('<bucket>');
      // Q-767: no client-side KmsKeyArn; the bucket's SSE-KMS encrypts the object.
      expect(action?.S3Action.KmsKeyArn).toBeUndefined();
      expect(JSON.stringify(action?.S3Action.IamRoleArn)).toContain('SesInboundRole');
    }
    expect(roleGrants(t, 'spur-test-ses-inbound').sort()).toEqual(
      [
        `Allow s3:PutObject on <bucket-arn>/t/${TENANT}/inbox/${CHANNEL_A}/* <bucket-arn>/t/${TENANT}/inbox/${CHANNEL_B}/*`,
        `Allow kms:Decrypt on <key-arn> if ${VIA('s3')}`,
        `Allow kms:GenerateDataKey on <key-arn> if ${VIA('s3')}`,
      ].sort(),
    );
    const trust = trustOf(t, 'spur-test-ses-inbound');
    expect(trust).toContain('ses.amazonaws.com');
    expect(trust).toContain(':receipt-rule-set/spur-test-inbound:receipt-rule/*');
    expect(resources(t, 'Custom::AWS')).toEqual([]);
  });

  it('WP-602c AC8 the storage bucket encrypts with the environment key, so stored mail is KMS-encrypted', () => {
    synthEnvironment('test').templates.storage.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } },
        ],
      },
    });
  });

  it('WP-602c AC8 a mailbox outside the configured domains is refused', () => {
    expect(() =>
      inboundWith({
        domains: ['in.example.com'],
        mailboxes: [{ ...mailboxes[0], recipient: 'x@other.example' }],
      }),
    ).toThrow(/inbound\.ses\.mailboxes\.0\.recipient/);
  });

  it.each([
    ['the same address', 'orders@in.example.com'],
    ['the same address in another case', 'Orders@IN.example.com'],
  ])('REQ-SEC-001 Q-766 WP-602c AC8 %s in two mailboxes is refused', (_, second) => {
    const other = '01900000-0000-7000-8000-000000000002';
    expect(() =>
      inboundWith({
        domains: ['in.example.com'],
        mailboxes: [
          { recipient: 'orders@in.example.com', tenantId: TENANT, channelId: CHANNEL_A },
          { recipient: second, tenantId: other, channelId: CHANNEL_B },
        ],
      }),
    ).toThrow(/inbound\.ses\.mailboxes\.1\.recipient: each address has one mailbox/);
  });

  it('WP-602c AC8 the rule set is activated only when the config says so', () => {
    const t = inboundWith({ active: true, domains: ['in.example.com'], mailboxes });
    const [, activate] = resources(t, 'Custom::AWS')[0] as [string, Resource];
    expect(JSON.stringify(activate.Properties.Create)).toContain('setActiveReceiptRuleSet');
    expect(JSON.stringify(activate.Properties.Create)).toContain('spur-test-inbound');
    expect(roleGrants(t, 'spur-test-ses-activate')).toEqual([
      'Allow ses:SetActiveReceiptRuleSet on *',
    ]);
    expect(wildcardResourceViolations(t)).toEqual([]);
    // WP-605: CDK's activation handler logs to a group with the configured retention.
    const [, handler] = resources(t, 'AWS::Lambda::Function')[0] as [string, Resource];
    const group = (handler.Properties.LoggingConfig as { LogGroup: { Ref: string } }).LogGroup.Ref;
    expect(t.findResources('AWS::Logs::LogGroup')[group]?.Properties.RetentionInDays).toBe(
      loadEnvironmentConfig('test').logRetentionDays,
    );
  });

  it('REQ-SEC-004 WP-602c AC7 an old Transfer security policy is refused, and internal endpoints use the application subnets without addresses', () => {
    expect(() => inboundWith({}, { securityPolicy: 'TransferSecurityPolicy-2018-11' })).toThrow(
      /inbound\.transfer\.securityPolicy/,
    );
    const t = inboundWith({}, { endpoint: 'internal', protocols: ['SFTP'] });
    const [, server] = resources(t, 'AWS::Transfer::Server')[0] as [string, Resource];
    expect(server.Properties.Protocols).toEqual(['SFTP']);
    expect(server.Properties.ProtocolDetails).toBeUndefined();
    const details = server.Properties.EndpointDetails as Record<string, unknown>;
    expect(details.AddressAllocationIds).toBeUndefined();
    expect(JSON.stringify(details.SubnetIds)).toMatch(/applicationSubnet/);
    expect(resources(t, 'AWS::EC2::EIP')).toEqual([]);
  });
});

describe('optional Transfer Family server (WP-844)', () => {
  const TRANSFER_RESOURCE_TYPES = [
    'AWS::Transfer::Server',
    'AWS::EC2::EIP',
    'AWS::EC2::SecurityGroup',
  ] as const;
  const outdirs: string[] = [];
  afterAll(() => {
    for (const dir of outdirs) rmSync(dir, { recursive: true, force: true });
  });

  /** The test config with the staging Transfer block: the same stacks with the server on. */
  function synthTestWithTransfer(): SpurStacks {
    const base = structuredClone(ENVIRONMENTS.test) as Record<string, unknown> & {
      inbound: Record<string, unknown>;
    };
    const staging = ENVIRONMENTS.staging as { inbound: { transfer: unknown } };
    const outdir = mkdtempSync(join(tmpdir(), 'b844-synth-'));
    outdirs.push(outdir);
    const app = new App({ outdir, context: { ...SPUR_APP_CONTEXT } });
    const config = parseEnvironmentConfig({
      ...base,
      account: DUMMY_ACCOUNTS.test,
      inbound: { ...base.inbound, transfer: structuredClone(staging.inbound.transfer) },
    });
    const stacks = buildSpurApp(app, config, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    app.synth();
    return stacks;
  }

  const exportNames = (t: Template) =>
    Object.values((t.toJSON().Outputs ?? {}) as Record<string, { Export?: { Name: string } }>).map(
      (o) => o.Export?.Name,
    );
  const transferActions = (t: Template) =>
    identityStatements(t).flatMap(({ statement }) =>
      asArray(statement.Action).filter((a) => a.startsWith('transfer:')),
    );
  /** `SPUR_TRANSFER_ENABLED` of every function with the adapter environment, or undefined. */
  const transferEnv = (t: Template) =>
    resources(t, 'AWS::Lambda::Function')
      .map(
        ([, f]) =>
          (f.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)
            ?.Variables,
      )
      .filter((v) => v?.SPUR_SQS_PROCESS_URL !== undefined)
      .map((v) => v?.SPUR_TRANSFER_ENABLED);
  const failedDeliveries = (t: Template) =>
    JSON.stringify(
      Object.values(t.findResources('AWS::CloudWatch::Alarm')).find((a) =>
        JSON.stringify(a.Properties.AlarmName).includes('eventbridge-delivery-failed'),
      ),
    );

  it('WP-844 AC2 with Transfer off the inbound stack has no Transfer server, addresses, group, roles, AS2 rule or outputs', () => {
    const { inbound } = synthEnvironment('test').templates;
    for (const type of TRANSFER_RESOURCE_TYPES) expect(resources(inbound, type)).toEqual([]);
    const roleNames = resources(inbound, 'AWS::IAM::Role').map(([, r]) => r.Properties.RoleName);
    expect(roleNames.filter((n) => String(n).startsWith('spur-test-transfer-'))).toEqual([]);
    const rules = resources(inbound, 'AWS::Events::Rule').map(([, r]) => r.Properties.Name);
    expect(rules).toEqual(['spur-test-inbox-object-created']);
    expect(JSON.stringify(inbound.toJSON())).not.toContain('aws.transfer');
    expect(exportNames(inbound).filter((n) => n?.includes('transfer'))).toEqual([]);
    expect(exportNames(inbound)).toEqual(
      expect.arrayContaining(['spur-test-ses-rule-set-name', 'spur-test-job-ingest-function-name']),
    );
    inbound.hasResourceProperties('AWS::SES::ReceiptRuleSet', { RuleSetName: 'spur-test-inbound' });
  });

  it('WP-844 AC4 with Transfer off no workers or API policy grants transfer actions and no function has SPUR_TRANSFER_ENABLED', () => {
    const { workers, api, inbound } = synthEnvironment('test').templates;
    for (const t of [workers, api, inbound]) {
      expect(transferActions(t)).toEqual([]);
      expect(transferEnv(t).filter((v) => v !== undefined)).toEqual([]);
    }
    const task = Object.values(workers.findResources('AWS::ECS::TaskDefinition'));
    expect(JSON.stringify(task)).not.toContain('SPUR_TRANSFER_ENABLED');
  });

  it('WP-844 AC5 with Transfer off the EventBridge failure alarm does not name the AS2 rule', () => {
    const { observability } = synthEnvironment('test').templates;
    const alarm = failedDeliveries(observability);
    expect(alarm).toContain('spur-test-inbox-object-created');
    expect(alarm).not.toContain('transfer-as2-events');
  });

  it('WP-844 AC3 AC4 AC5 with Transfer on the server, AS2 grants, environment value and alarm term are all there', () => {
    const stacks = synthTestWithTransfer();
    const inbound = Template.fromStack(stacks.inbound);
    const workers = Template.fromStack(stacks.workers);
    const api = Template.fromStack(stacks.api);
    expect(resources(inbound, 'AWS::Transfer::Server')).toHaveLength(1);
    expect(exportNames(inbound)).toEqual(
      expect.arrayContaining([
        'spur-test-transfer-server-id',
        'spur-test-transfer-server-endpoint',
      ]),
    );
    expect([...new Set(transferActions(workers))].sort()).toEqual([
      'transfer:DescribeConnector',
      'transfer:StartFileTransfer',
    ]);
    for (const t of [workers, api, inbound]) {
      const values = transferEnv(t);
      expect(values.length).toBeGreaterThan(0);
      expect(new Set(values)).toEqual(new Set(['true']));
    }
    const task = Object.values(workers.findResources('AWS::ECS::TaskDefinition'));
    expect(JSON.stringify(task)).toContain('"Name":"SPUR_TRANSFER_ENABLED","Value":"true"');
    const observability = Template.fromStack(stacks.observability);
    expect(failedDeliveries(observability)).toContain('spur-test-transfer-as2-events');
  });
});
