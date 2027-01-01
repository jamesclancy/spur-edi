import { z } from 'zod';

export const ENVIRONMENT_NAMES = ['test', 'staging', 'prod'] as const;
export type EnvironmentName = (typeof ENVIRONMENT_NAMES)[number];

/** Q-073: staged uploads under `t/<tenantId>/uploads/` expire after one day. Not configurable. */
export const STAGING_RETENTION_DAYS = 1;

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_CIDR = new RegExp(`^${OCTET}(\\.${OCTET}){3}/(\\d|[12]\\d|3[0-2])$`);

/** True when every host bit of the CIDR is zero, so it names a network and not an address. */
function isNetworkAddress(cidr: string): boolean {
  const [address = '', prefix = '0'] = cidr.split('/');
  const value = address.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
  const hostBits = 32 - Number(prefix);
  return value % 2 ** hostBits === 0;
}

const vpcCidr = z
  .string()
  .regex(IPV4_CIDR, 'must be an IPv4 CIDR such as 10.10.0.0/16')
  .refine(isNetworkAddress, 'must have every host bit zero')
  .refine((cidr) => {
    const prefix = Number(cidr.split('/')[1]);
    return prefix >= 16 && prefix <= 20;
  }, 'prefix must be /16 to /20 so each AZ gets three subnets');

const days = z.number().int().positive();

/** S3 bucket naming rules: 3 to 63 characters, lower case, digits, dots and hyphens. */
const bucketName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be a valid S3 bucket name (lower case)');

const origin = z
  .string()
  .regex(/^https:\/\/[a-z0-9.-]+(:\d+)?$/, 'must be an https origin without a path');

/** A DNS host name in lower case, such as console.example.com. */
const hostName = z
  .string()
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
    'must be a lower-case DNS name such as console.example.com',
  );

/**
 * The environment's domains (WP-603 deliverable 7). The hosted zone is named by id, so synth
 * needs no lookup; certificates are validated by DNS in it.
 */
const domains = z.strictObject({
  /** A Route 53 public hosted zone id; a placeholder in the committed files. */
  hostedZoneId: z.string().regex(/^Z[A-Z0-9]{1,31}$/, 'must be a Route 53 hosted zone id'),
  zoneName: hostName,
  /** The console's CloudFront distribution. */
  console: hostName,
  /** The API's CloudFront distribution, with WAF (Q-694 point 1). */
  api: hostName,
});

/** AWS WAF rate-based rules count requests over this window (seconds). */
const WAF_WINDOWS = [60, 120, 300, 600] as const;

/** A WAF rate limit: requests per evaluation window; WAF's minimum is 10. */
const wafLimit = z.number().int().min(10).max(2_000_000_000);

/**
 * The API edge (Q-694 point 3): WAF limits and API Gateway stage throttling, with documented
 * defaults.
 */
const edge = z.strictObject({
  waf: z
    .strictObject({
      /** REQ-SEC-006: requests per window to one `/inbound/{tenant}/{channel}` path. */
      inboundPerPathLimit: wafLimit.default(600),
      /** Requests per window from one client IP, to any API path (console calls excluded). */
      perIpLimit: wafLimit.default(3000),
      /** Requests per window from one browser IP to the console (its own web ACL). */
      consolePerIpLimit: wafLimit.default(3000),
      evaluationWindowSeconds: z
        .number()
        .refine((n) => (WAF_WINDOWS as readonly number[]).includes(n), {
          message: `must be one of ${WAF_WINDOWS.join(', ')}`,
        })
        .default(300),
    })
    .prefault({}),
  /** The HTTP API stages' steady-state rate (requests per second) and burst. */
  throttle: z
    .strictObject({
      rateLimit: z.number().positive().max(10_000).default(500),
      burstLimit: z.number().int().positive().max(5_000).default(1000),
    })
    .prefault({}),
});

/**
 * The regional custom domain with mutual TLS for `http-in` channels that require client
 * certificates (REQ-CH-008, Q-694 point 2). Optional: without it there is no mTLS domain. The
 * truststore (PEM bundle of the CAs partners' certificates chain to) is uploaded by the operator
 * to the private truststore bucket the edge stack creates.
 */
const mtls = z.strictObject({
  domain: hostName,
  /** The truststore object's key in the truststore bucket. */
  truststoreKey: z.string().regex(/^[A-Za-z0-9!_.*'()/-]{1,1024}$/, 'must be an S3 object key'),
  /** Pins an object version; without it the latest version is read at each deploy. */
  truststoreVersion: z.string().min(1).optional(),
});

/**
 * A federated provider's attribute mapping (CR-039 option D): `email` and `email_verified` only,
 * each from a claim or SAML attribute the provider sends. `emailVerified` is optional here so the
 * refusal can name the provider (see `superRefine`); a provider without it fails synth.
 */
const federatedAttributeMapping = z.strictObject({
  email: z.string().min(1),
  emailVerified: z.string().min(1).optional(),
});

/** Cognito identity provider names: 3 to 32 characters, letters, digits and hyphens. */
const providerName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{1,30}[A-Za-z0-9]$/, 'must be 3 to 32 letters, digits or hyphens')
  .refine((name) => name.toLowerCase() !== 'cognito', 'must not be "Cognito"')
  // WP-810: `spur-` names are tenant providers' (CR-091, Q-1067), which bind their users to a
  // tenant; a platform provider never binds anyone.
  .refine((name) => !name.toLowerCase().startsWith('spur-'), 'must not start with "spur-"');

const httpsUrl = z.url({ protocol: /^https$/ });

/** A SAML or OIDC identity provider of the user pool (WP-603b deliverable 2). */
const identityProvider = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('saml'),
    name: providerName,
    /** The IdP's metadata document. */
    metadataUrl: httpsUrl,
    attributeMapping: federatedAttributeMapping,
  }),
  z.strictObject({
    type: z.literal('oidc'),
    name: providerName,
    issuer: httpsUrl,
    clientId: z.string().min(1),
    /** Scopes asked of the provider; `email` must be among them for the mapping to work. */
    scopes: z.array(z.string().min(1)).min(1).default(['openid', 'email']),
    attributeMapping: federatedAttributeMapping,
  }),
]);
export type IdentityProviderConfig = z.output<typeof identityProvider>;

/** A Cognito domain prefix: lower case, digits, hyphens; no reserved word. */
const cognitoDomainPrefix = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, 'must be lower case letters, digits and hyphens')
  .refine((p) => !/aws|amazon|cognito/.test(p), 'must not contain aws, amazon or cognito');

/** Cognito's token validity limits: access and ID 5 min to 1 day, refresh 1 hour to 10 years. */
const tokenMinutes = z.number().int().min(5).max(1440);

/**
 * A redirect URL of an MCP client: https, or http on a loopback host for a client on the user's own
 * machine (RFC 8252 section 7.3); no fragment.
 */
const mcpRedirectUrl = z.url({ protocol: /^https?$/ }).refine((raw) => {
  const url = new URL(raw);
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
  return url.hash === '' && (url.protocol === 'https:' || loopback);
}, 'must be https, or http on localhost, with no fragment');

/**
 * WP-819: the app client of MCP clients (assistants calling the hosted MCP server), separate from
 * the console's. Absent by default, so no deployment changes until one names its MCP clients'
 * redirect URLs (Q-956: the hosted server is off by default).
 */
const mcpClient = z.strictObject({
  /** The MCP clients' redirect URLs (Cognito has no dynamic client registration). */
  callbackUrls: z.array(mcpRedirectUrl).min(1).max(100),
  logoutUrls: z.array(mcpRedirectUrl).max(100).default([]),
  /** Short-lived access tokens (deliverable 6); the client refreshes. */
  accessTokenMinutes: tokenMinutes.default(15),
  refreshTokenDays: z.number().int().min(1).max(30).default(7),
});

/**
 * The Cognito user pool and the console's app client (WP-603b, ADR-010, Q-699).
 */
const auth = z.strictObject({
  /** AC7: off unless the environment turns it on. */
  selfSignUp: z.boolean().default(false),
  /** The hosted sign-in domain: a Cognito prefix, or a custom host in the zone. */
  domain: z.union([
    z.strictObject({ prefix: cognitoDomainPrefix }),
    z.strictObject({ customDomain: hostName }),
  ]),
  passwordPolicy: z
    .strictObject({
      minLength: z.number().int().min(8).max(99).default(12),
      requireLowercase: z.boolean().default(true),
      requireUppercase: z.boolean().default(true),
      requireDigits: z.boolean().default(true),
      requireSymbols: z.boolean().default(true),
      tempPasswordValidityDays: z.number().int().min(1).max(365).default(3),
    })
    .prefault({}),
  /**
   * Threat protection for sign-in (Cognito's advanced security): `off` keeps the Essentials plan,
   * `audit` and `enforced` need the Plus plan.
   */
  threatProtection: z.enum(['off', 'audit', 'enforced']),
  tokenValidity: z
    .strictObject({
      accessTokenMinutes: tokenMinutes.default(60),
      idTokenMinutes: tokenMinutes.default(60),
      refreshTokenDays: z.number().int().min(1).max(3650).default(30),
    })
    .prefault({}),
  /** Federation; none by default. */
  identityProviders: z.array(identityProvider).default([]),
  /** WP-819: the MCP app client and resource server; none by default. */
  mcpClient: mcpClient.optional(),
});

/**
 * WP-820 (Q-956): the hosted MCP server, off by default so no deployment changes until an operator
 * turns it on after the G7 review. On, it needs `domainName` (in the hosted zone) and the MCP app
 * client (`auth.mcpClient`, WP-819), whose id is the server's audience.
 */
const mcp = z.strictObject({
  enabled: z.boolean().default(false),
  /** The MCP server's own custom domain; the resource is `https://<domainName>/mcp`. */
  domainName: hostName.optional(),
  /** REQ-MCP-009: tool calls per subject per minute (`SPUR_MCP_CALLS_PER_MINUTE`). */
  callsPerMinute: z.number().int().min(1).max(10_000).default(60),
  /** Browser origins allowed to call the endpoint (`SPUR_MCP_ALLOWED_ORIGINS`); none by default. */
  allowedOrigins: z.array(origin).max(50).default([]),
  /** The function behind API Gateway, which waits at most 29 s. */
  function: z
    .strictObject({
      memoryMiB: z.number().int().min(128).max(10_240),
      timeoutSeconds: z.number().int().min(1).max(29),
    })
    .default({ memoryMiB: 512, timeoutSeconds: 29 }),
  /** The route's own WAF per-IP limit, over the API's evaluation window. */
  perIpLimit: wafLimit.default(3000),
  /** The route's stage throttling: steady-state requests per second and burst. */
  throttle: z
    .strictObject({
      rateLimit: z.number().positive().max(10_000).default(100),
      burstLimit: z.number().int().positive().max(5_000).default(200),
    })
    .prefault({}),
});

/** NFR-12: Aurora backups (and so point-in-time recovery) reach back 35 days in prod. */
export const PROD_BACKUP_RETENTION_DAYS = 35;

/** Aurora Serverless v2 capacity in ACUs, in steps of 0.5. */
const acu = z
  .number()
  .min(0.5)
  .max(256)
  .refine((n) => Number.isInteger(n * 2), 'must be a multiple of 0.5');

const database = z.strictObject({
  /** ADR-003: Aurora's supported PostgreSQL 17 minor, e.g. 17.9. */
  engineVersion: z.string().regex(/^17\.\d+$/, 'must be an Aurora PostgreSQL 17.x version'),
  minCapacity: acu,
  maxCapacity: acu,
  /** NFR-12: 35 in prod; 1 to 35 elsewhere. */
  backupRetentionDays: z.number().int().min(1).max(35),
});

/** An OpenSearch Service instance type such as r7g.large.search. */
const searchInstanceType = z
  .string()
  .regex(/^[a-z0-9]+\.[a-z0-9]+\.search$/, 'must be an instance type such as r7g.large.search');

const search = z.strictObject({
  /** ADR-005: the latest OpenSearch version the service supports, e.g. 3.7. */
  engineVersion: z.string().regex(/^\d+\.\d+$/, 'must be an OpenSearch version such as 3.7'),
  /** Data nodes, spread evenly over the AZs (NFR-07). */
  dataNodes: z.number().int().positive(),
  dataNodeInstanceType: searchInstanceType,
  /** Dedicated master nodes: three or five, or none. */
  masterNodes: z.union([z.literal(3), z.literal(5)]).optional(),
  masterNodeInstanceType: searchInstanceType.optional(),
  /** gp3 volume per data node. */
  volumeSizeGiB: z.number().int().min(10).max(16384),
});

/** CloudWatch Logs retention values (days) that a log group accepts. */
export const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288,
  3653,
] as const;

const logRetentionDays = z
  .number()
  .refine(
    (n) => (LOG_RETENTION_DAYS as readonly number[]).includes(n),
    `must be one of ${LOG_RETENTION_DAYS.join(', ')}`,
  );

/** One Lambda function's size (WP-602 deliverable 2). Lambda allows 128 MB to 10,240 MB. */
const functionSize = z.strictObject({
  memoryMiB: z.number().int().min(128).max(10_240),
  /** Lambda's limit is 900 seconds; queue visibility timeouts are six times this. */
  timeoutSeconds: z.number().int().min(1).max(900),
});

/** A function in the channel subnets, with reserved concurrency (section 4). */
const channelFunctionSize = functionSize.extend({
  /** At least 2: the SQS event source's maximum concurrency matches it, and Lambda's minimum is 2. */
  reservedConcurrency: z.number().int().min(2),
});

/** API Gateway HTTP APIs time out an integration after 30 s; the function must answer first. */
const apiTimeout = z.number().int().min(1).max(29);

const functions = z.strictObject({
  pollChannel: channelFunctionSize,
  process: functionSize,
  flush: functionSize,
  deliver: channelFunctionSize,
  housekeeping: functionSize,
  indexer: functionSize,
  /** WP-609: the tracking table's stream to Data Firehose (Q-696). */
  analytics: functionSize,
  /**
   * WP-711: the user pool's pre-token-generation trigger. Cognito waits at most 5 s for it.
   * Defaults, so the committed configs need no entry.
   */
  preTokenGeneration: functionSize
    .extend({ timeoutSeconds: z.number().int().min(1).max(5) })
    .default({ memoryMiB: 256, timeoutSeconds: 5 }),
  /** Q-725: invoked synchronously by the API, so it must answer inside API Gateway's 30 s. */
  channelTest: functionSize.extend({ timeoutSeconds: z.number().int().min(1).max(25) }),
  /** WP-602c: receives pushed files and AS2 MDN events (Q-691). */
  jobIngest: functionSize,
  /**
   * WP-813: event webhook deliveries, in the channel subnets. A batch is at most 10 POSTs of at
   * most 5 seconds each, sent in parallel. Defaults, so the committed configs need no entry.
   */
  webhook: channelFunctionSize.default({
    memoryMiB: 512,
    timeoutSeconds: 60,
    reservedConcurrency: 10,
  }),
  /**
   * The API (WP-602b) behind API Gateway, which waits at most 30 s. `provisionedConcurrency`
   * keeps instances warm for NFR-11; 0 (the default) turns it off.
   */
  api: functionSize.extend({
    timeoutSeconds: apiTimeout,
    provisionedConcurrency: z.number().int().min(0).default(0),
  }),
  /** `inbound-http` (WP-602b), also behind API Gateway. */
  inboundHttp: functionSize.extend({ timeoutSeconds: apiTimeout }),
  /**
   * `import` (WP-720, Q-750): the config bundle import the API invokes asynchronously, so it is
   * not bound by API Gateway's 30 s; a bundle at the Q-657 limit compiles 1,000 mappings.
   */
  import: functionSize,
  /** `migrate` (WP-606): the deploy workflow waits for it before new code goes live. */
  migrate: functionSize,
  /** The console's OpenNext server function (WP-603), behind CloudFront (60 s origin timeout). */
  webServer: functionSize.extend({ timeoutSeconds: z.number().int().min(1).max(60) }),
});

/**
 * The lease a `large` job takes (`LARGE_LEASE_SECONDS` in packages/engine/src/large.ts, 4 hours).
 * Nothing renews it, so the task must stop before it ends (#346 review).
 */
export const LARGE_LEASE_SECONDS = 4 * 60 * 60;
/** The task's timeout leaves this much of the lease for the process to stop and its logs to flush. */
export const LARGE_TASK_LEASE_MARGIN_SECONDS = 10 * 60;
/** The Lambda cap (`SPUR_MAX_FILE_BYTES`'s default, NFR-06); the large-file cap must be above it. */
export const LAMBDA_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Fargate's memory choices for each CPU value (Linux), in MiB: min, max, step. */
export const FARGATE_MEMORY: Readonly<Record<number, readonly [number, number, number]>> = {
  256: [512, 2048, 512],
  512: [1024, 4096, 1024],
  1024: [2048, 8192, 1024],
  2048: [4096, 16_384, 1024],
  4096: [8192, 30_720, 1024],
};

/** Whether Fargate offers this CPU and memory pair. 256 CPU also allows 512 MiB steps. */
export function isFargateSize(cpu: number, memoryMiB: number): boolean {
  const range = FARGATE_MEMORY[cpu];
  if (range === undefined) return false;
  const [min, max, step] = range;
  return memoryMiB >= min && memoryMiB <= max && (memoryMiB - min) % step === 0;
}

/**
 * The large-file path (CR-044, WP-709b): the large-file cap every function gets as
 * `SPUR_LARGE_FILE_MAX_BYTES`, and the size of the Fargate task that runs a `large` job.
 */
const largeFiles = z
  .strictObject({
    /** CR-044 open point 2: 2 GiB suggested; above the Lambda cap. */
    maxFileBytes: z.number().int().gt(LAMBDA_MAX_FILE_BYTES),
    task: z.strictObject({
      /** CR-044 open point 4: 2 vCPU, 8 GiB and 50 GiB suggested. */
      cpu: z.number().int(),
      memoryMiB: z.number().int(),
      /** Fargate allows 21 to 200 GiB of ephemeral storage. */
      ephemeralStorageGiB: z.number().int().min(21).max(200),
      /** The task is stopped after this long, inside the lease of its job. */
      timeoutSeconds: z
        .number()
        .int()
        .min(60)
        .max(LARGE_LEASE_SECONDS - LARGE_TASK_LEASE_MARGIN_SECONDS),
    }),
  })
  .superRefine((large, ctx) => {
    if (!isFargateSize(large.task.cpu, large.task.memoryMiB)) {
      ctx.addIssue({
        code: 'custom',
        path: ['task', 'memoryMiB'],
        message: `${large.task.cpu} CPU with ${large.task.memoryMiB} MiB is not a Fargate size`,
      });
    }
  });

/**
 * Transfer Family security policies with TLS 1.2 or later and modern SSH ciphers only (REQ-SEC-004).
 * Older policies, which allow CBC ciphers, SHA-1 MACs or TLS 1.0 and 1.1, are refused.
 */
export const TRANSFER_SECURITY_POLICIES = [
  'TransferSecurityPolicy-2024-01',
  'TransferSecurityPolicy-FIPS-2024-01',
  'TransferSecurityPolicy-2025-03',
  'TransferSecurityPolicy-FIPS-2025-03',
] as const;

const uuid = z.uuid();

/** A mail domain SES receives for. */
const mailDomain = z
  .string()
  .regex(/^(?!-)[a-z0-9-]{1,63}(\.(?!-)[a-z0-9-]{1,63})+$/, 'must be a lower-case domain name');

/**
 * The pushed-file edge (WP-602c): Transfer Family and SES inbound. WP-844: `transfer` is optional;
 * without it the environment has no Transfer Family server, so no SFTP or AS2 push and no `as2`
 * channels (a server is billed per protocol per hour, idle or not).
 */
const inbound = z.strictObject({
  transfer: z
    .strictObject({
      /** The protocols of the one server; both by default. */
      protocols: z
        .array(z.enum(['SFTP', 'AS2']))
        .min(1)
        .refine((p) => new Set(p).size === p.length, 'must be distinct')
        .default(['SFTP', 'AS2']),
      /** `internet-facing`: public subnets with own Elastic IPs; `internal`: application subnets. */
      endpoint: z.enum(['internet-facing', 'internal']),
      securityPolicy: z.enum(TRANSFER_SECURITY_POLICIES),
      /** Networks allowed to reach SFTP (22) and AS2 (5080). */
      ingressCidrs: z.array(z.union([z.cidrv4(), z.cidrv6()])).min(1),
    })
    .optional(),
  ses: z.strictObject({
    /**
     * Activates the rule set. Only one rule set per region can be active, so it is created
     * inactive unless this is true (WP-602c deliverable 6).
     */
    active: z.boolean().default(false),
    /** The mail domains SES receives for; verification and MX records are configuration. */
    domains: z.array(mailDomain).default([]),
    /**
     * Q-766: one address per `ses-in` channel; its mail goes to that channel's inbox prefix
     * `t/<tenantId>/inbox/<channelId>/`. The address must be in one of `domains`.
     */
    mailboxes: z
      .array(z.strictObject({ recipient: z.email(), tenantId: uuid, channelId: uuid }))
      .default([]),
  }),
});

/** A CloudWatch alarm period: whole minutes. */
const alarmPeriod = (max: number) =>
  z
    .number()
    .int()
    .min(60)
    .max(max)
    .refine((n) => n % 60 === 0, 'must be a whole number of minutes, in seconds');

/** An AWS-published Lambda layer version, by ARN. */
const LAYER_ARN = /^arn:aws:lambda:([a-z]{2}(?:-[a-z]+)+-\d):(\d{12}):layer:[A-Za-z0-9_-]+:\d+$/;

/**
 * The AWS Distro for OpenTelemetry layer for Node.js on arm64 in us-east-1 (Q-777), the release
 * the committed configs pin: the ARN AWS publishes in aws-observability/aws-otel-lambda
 * (`nodejs/sample-apps/aws-sdk/deploy/wrapper/layer_arm64.tf`). This legacy layer's page is
 * deprecated in favour of the ADOT Application Signals layers; Q-811 records the G6 checks.
 */
export const ADOT_LAYER_ARN =
  'arn:aws:lambda:us-east-1:901920570463:layer:aws-otel-nodejs-arm64-ver-1-30-2:6';

/** Alarms, their topic and tracing (WP-605, section 16). */
const observability = z.strictObject({
  /** Email addresses subscribed to the alarm topic; none by default. */
  alarmEmails: z.array(z.email()).default([]),
  /** The period of alarms whose window section 16 does not give. */
  periodSeconds: alarmPeriod(3600).default(300),
  /**
   * REQ-CH-011: the window in which three failed polls raise the alarm. At most three hours, the
   * span of data a Metrics Insights query reads (Q-810).
   */
  channelPollWindowSeconds: alarmPeriod(10_800).default(3600),
  /** The ADOT Lambda layer for Node.js on arm64, version pinned (section 16 traces). */
  adotLayerArn: z.string().regex(LAYER_ARN, 'must be a Lambda layer version ARN'),
});

/** The indexer's DynamoDB Streams event source (WP-602 deliverable 6). */
const indexerStream = z.strictObject({
  batchSize: z.number().int().min(1).max(10_000),
  maxBatchingWindowSeconds: z.number().int().min(0).max(300),
  /** Bounded: a poison record goes to the DLQ after this many retries. */
  retryAttempts: z.number().int().min(0).max(10_000),
});

/** Athena's smallest per-query scan limit is 10 MB. */
const ATHENA_MIN_CUTOFF_BYTES = 10 * 1024 * 1024;

/** WP-609: analytics bucket, Firehose buffering, the forwarder's stream and Athena (section 7). */
const analytics = z.strictObject({
  versioned: z.boolean(),
  /** Athena query results and Firehose error output expire; Iceberg files never do. */
  resultsDays: days,
  errorDays: days,
  noncurrentVersionDays: days,
  /** Firehose buffers to Iceberg for this long or this many MiB, whichever comes first. */
  bufferIntervalSeconds: z.number().int().min(0).max(900),
  bufferSizeMiB: z.number().int().min(1).max(128),
  stream: indexerStream,
  /** The workgroup cancels a query that scans more (Athena: at least 10 MB). */
  bytesScannedCutoffBytes: z.number().int().min(ATHENA_MIN_CUTOFF_BYTES),
});

/**
 * NFR-10 (WP-608c): the monthly cost budget, alarmed on the alarm topic. Unset until G6 fixes the
 * number from the load test; while unset no budget is created.
 */
const cost = z.strictObject({
  monthlyBudgetUsd: z.number().positive().optional(),
});

/** CR-039 option D: why a federated provider without an `email_verified` mapping is refused. */
export function missingEmailVerifiedMessage(provider: string): string {
  return (
    `identity provider "${provider}" must map email_verified from the provider's verified-email ` +
    'claim (CR-039 option D)'
  );
}

export const environmentConfigSchema = z
  .strictObject({
    envName: z.enum(ENVIRONMENT_NAMES),
    /** Placeholder in the committed files; the real id comes from context or the environment. */
    account: z.string().regex(/^\d{12}$/, 'must be a 12-digit AWS account id'),
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'must be an AWS region such as us-east-1'),
    /** Explicit AZ names, so synth needs no lookups. At least two (NFR-07). */
    availabilityZones: z
      .array(z.string())
      .min(2, 'needs at least two AZs (NFR-07)')
      .max(5, 'at most five AZs (three subnet groups must fit in 16 subnets)'),
    vpcCidr,
    /** One NAT gateway, each with an Elastic IP, per AZ (REQ-ARC-004, NFR-07). */
    natGateways: z.number().int().positive(),
    retention: z.strictObject({
      /** REQ-BLOB-003: payloads 90 days by default. */
      payloadDays: days.default(90),
      /** Q-703: no default; each environment must set it. */
      archiveDays: days,
      /** NFR-12: how long versioning keeps an overwritten or deleted object. */
      noncurrentVersionDays: days,
    }),
    /** Bucket names are global, so the name can be overridden. */
    payloadBucketName: bucketName.optional(),
    /** Console origins allowed to PUT and GET through presigned URLs (CORS). */
    consoleOrigins: z.array(origin).min(1),
    /** Aurora PostgreSQL Serverless v2 (WP-601b). */
    database,
    /** OpenSearch Service domain (WP-601b). */
    search,
    /** Lambda functions of the workers stack (WP-602). */
    functions,
    /** The large-file queue's Fargate task and the large-file cap (WP-709b, CR-044). */
    largeFiles,
    /** Retention of every function's log group. */
    logRetentionDays,
    indexerStream,
    analytics,
    inbound,
    /** Alarm topic subscriptions, alarm periods and the ADOT layer (WP-605). */
    observability,
    /** The cost budget (NFR-10, WP-608c). */
    cost: cost.default({}),
    /**
     * Operator networks a channel may reach despite REQ-SEC-012 (`SPUR_CHANNEL_ALLOWED_NETWORKS`,
     * the same value for the API and the workers, P6 note 6).
     */
    channelAllowedNetworks: z.array(z.union([z.cidrv4(), z.cidrv6()])).default([]),
    /** `SPUR_SES_SENDER`, the From address of mail the deployment sends. */
    mailSender: z.email(),
    /**
     * The Cognito user pool; `SPUR_OIDC_*` and the console's `OIDC_*` come from it (WP-603b,
     * Q-730).
     */
    auth,
    /** Route 53 zone and host names of the console and API (WP-603). */
    domains,
    /** WAF limits and stage throttling of the API edge (WP-603, Q-694). */
    edge: edge.prefault({}),
    /** The mutual TLS domain for `http-in` (WP-603, REQ-CH-008); absent means none. */
    mtls: mtls.optional(),
    /** The hosted MCP server (WP-820, Q-956); off by default. */
    mcp: mcp.prefault({}),
    /** Stack termination protection, and deletion protection of the database and table. */
    deletionProtection: z.boolean(),
    /** What happens to stateful resources (key, bucket, Elastic IPs) when a stack is deleted. */
    removalPolicy: z.enum(['retain', 'destroy']),
  })
  .superRefine((config, ctx) => {
    const outside = config.availabilityZones.filter(
      (az) => !new RegExp(`^${config.region}[a-z]$`).test(az),
    );
    if (outside.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['availabilityZones'],
        message: `not in region ${config.region}: ${outside.join(', ')}`,
      });
    }
    // Q-777: CloudFront certificates and CLOUDFRONT-scope web ACLs exist only in us-east-1,
    // and the edge stacks create them beside their origins.
    if (config.region !== 'us-east-1') {
      ctx.addIssue({
        code: 'custom',
        path: ['region'],
        message: 'must be us-east-1: the edge stacks create CloudFront certificates and WAF there',
      });
    }
    const layerRegion = LAYER_ARN.exec(config.observability.adotLayerArn)?.[1];
    if (layerRegion !== undefined && layerRegion !== config.region) {
      ctx.addIssue({
        code: 'custom',
        path: ['observability', 'adotLayerArn'],
        message: `must be a layer in ${config.region}`,
      });
    }
    const inZone = (name: string) =>
      name === config.domains.zoneName || name.endsWith(`.${config.domains.zoneName}`);
    const hosts = { console: config.domains.console, api: config.domains.api };
    for (const [key, name] of Object.entries(hosts)) {
      if (!inZone(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['domains', key],
          message: `must be in the hosted zone ${config.domains.zoneName}`,
        });
      }
    }
    if ('customDomain' in config.auth.domain && !inZone(config.auth.domain.customDomain)) {
      ctx.addIssue({
        code: 'custom',
        path: ['auth', 'domain', 'customDomain'],
        message: `must be in the hosted zone ${config.domains.zoneName}`,
      });
    }
    const providerNames = new Set<string>();
    config.auth.identityProviders.forEach((provider, i) => {
      // CR-039 option D: an email the provider has not verified must never reach a token.
      if (provider.attributeMapping.emailVerified === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['auth', 'identityProviders', i, 'attributeMapping', 'emailVerified'],
          message: missingEmailVerifiedMessage(provider.name),
        });
      }
      if (providerNames.has(provider.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['auth', 'identityProviders', i, 'name'],
          message: 'must be distinct',
        });
      }
      providerNames.add(provider.name);
    });
    if (config.mtls !== undefined && !inZone(config.mtls.domain)) {
      ctx.addIssue({
        code: 'custom',
        path: ['mtls', 'domain'],
        message: `must be in the hosted zone ${config.domains.zoneName}`,
      });
    }
    if (config.mcp.enabled) {
      const name = config.mcp.domainName;
      if (name === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['mcp', 'domainName'],
          message: 'is required when mcp.enabled is true',
        });
      } else if (!inZone(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['mcp', 'domainName'],
          message: `must be in the hosted zone ${config.domains.zoneName}`,
        });
      } else if ([config.domains.api, config.domains.console, config.mtls?.domain].includes(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['mcp', 'domainName'],
          message: 'must differ from the API, console and mTLS domains',
        });
      }
      // The hosted server accepts only access tokens of the MCP app client (REQ-MCP-002).
      if (config.auth.mcpClient === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['auth', 'mcpClient'],
          message: 'is required when mcp.enabled is true (the hosted server is its audience)',
        });
      }
    }
    // P6 note 1 and CORS: the console's own origin must be allowed to use presigned URLs.
    if (!config.consoleOrigins.includes(`https://${config.domains.console}`)) {
      ctx.addIssue({
        code: 'custom',
        path: ['consoleOrigins'],
        message: `must include https://${config.domains.console}`,
      });
    }
    if (new Set(config.availabilityZones).size !== config.availabilityZones.length) {
      ctx.addIssue({ code: 'custom', path: ['availabilityZones'], message: 'must be distinct' });
    }
    if (config.natGateways !== config.availabilityZones.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['natGateways'],
        message: 'must equal the number of AZs (one NAT gateway per AZ)',
      });
    }
    if (config.database.minCapacity > config.database.maxCapacity) {
      ctx.addIssue({
        code: 'custom',
        path: ['database', 'minCapacity'],
        message: 'must not exceed database.maxCapacity',
      });
    }
    if (
      config.envName === 'prod' &&
      config.database.backupRetentionDays !== PROD_BACKUP_RETENTION_DAYS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['database', 'backupRetentionDays'],
        message: `must be ${PROD_BACKUP_RETENTION_DAYS} in prod (NFR-12)`,
      });
    }
    const azCount = config.availabilityZones.length;
    if (azCount > 3) {
      ctx.addIssue({
        code: 'custom',
        path: ['search'],
        message: 'OpenSearch zone awareness spans two or three AZs; configure at most three AZs',
      });
    }
    if (config.search.dataNodes % azCount !== 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['search', 'dataNodes'],
        message: `must be a multiple of the number of AZs (${azCount})`,
      });
    }
    if (
      (config.search.masterNodes === undefined) !==
      (config.search.masterNodeInstanceType === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['search', 'masterNodeInstanceType'],
        message:
          'dedicated master nodes need both search.masterNodes and search.masterNodeInstanceType',
      });
    }
    const domains = new Set(config.inbound.ses.domains);
    const channels = new Set<string>();
    const recipients = new Set<string>();
    config.inbound.ses.mailboxes.forEach((mailbox, i) => {
      // SES matches recipients case-insensitively and runs every matching rule: one address in
      // two mailboxes would store each message in both channels' inboxes, across tenants.
      const recipient = mailbox.recipient.toLowerCase();
      if (recipients.has(recipient)) {
        ctx.addIssue({
          code: 'custom',
          path: ['inbound', 'ses', 'mailboxes', i, 'recipient'],
          message: 'each address has one mailbox (compared ignoring case)',
        });
      }
      recipients.add(recipient);
      const domain = mailbox.recipient.slice(mailbox.recipient.lastIndexOf('@') + 1);
      if (!domains.has(domain.toLowerCase())) {
        ctx.addIssue({
          code: 'custom',
          path: ['inbound', 'ses', 'mailboxes', i, 'recipient'],
          message: 'must be in one of inbound.ses.domains',
        });
      }
      if (channels.has(mailbox.channelId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['inbound', 'ses', 'mailboxes', i, 'channelId'],
          message: 'each channel has one mailbox',
        });
      }
      channels.add(mailbox.channelId);
    });
    if (config.envName !== 'test') {
      if (config.removalPolicy !== 'retain') {
        ctx.addIssue({
          code: 'custom',
          path: ['removalPolicy'],
          message: `must be "retain" in ${config.envName}`,
        });
      }
      if (!config.deletionProtection) {
        ctx.addIssue({
          code: 'custom',
          path: ['deletionProtection'],
          message: `must be true in ${config.envName}`,
        });
      }
    }
  })
  .transform((config) => ({
    ...config,
    payloadBucketName: config.payloadBucketName ?? `spur-${config.envName}-payloads`,
  }));

/** What an environment file provides; defaults are filled in by the schema. */
export type EnvironmentConfigInput = z.input<typeof environmentConfigSchema>;
export type EnvironmentConfig = z.output<typeof environmentConfigSchema>;
