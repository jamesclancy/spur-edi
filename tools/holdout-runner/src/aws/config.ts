import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  as2ConnectorIdSchema,
  as2ProfileIdSchema,
  as2ServerIdSchema,
  hostKeyFingerprintSchema,
} from '@spur/channels';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { isLocalEndpoint } from '../local/endpoint.ts';
import { UsageError } from '../manifest.ts';

// The `--target-config` file of `--target aws` (WP-608d deliverable 1): where the staging API,
// the migrate function and the twins are. It holds no secret: AWS credentials come from the
// operator's environment (the default chain), each scenario's API key from create-tenant
// (Q-698), and a twin password or the s3 twin's keys only as a reference to a variable or a file
// (WP-608f, CR-065 section 5 and Amendment 1), so every object is strict and a literal secret
// or a field such as `apiKey` is refused.

/** An https URL, or http to a loopback or compose endpoint (the offline stand-in, Q-690). */
const endpoint = (what: string) =>
  z
    .url({ protocol: /^https?$/, error: `an http(s) URL of ${what}` })
    .refine((v) => v.startsWith('https://') || isLocalEndpoint(v), {
      error: 'an https URL, or an http URL on a loopback address, localhost or a compose service',
    })
    .refine(
      (v) => {
        const u = new URL(v);
        return u.username === '' && u.password === '' && u.search === '' && u.hash === '';
      },
      { error: 'a URL without credentials, query or fragment' },
    );

/**
 * Q-690: never production. The CDK names every resource `spur-<env>-…`; a production name is
 * refused whatever `env` says, as WP-608's load generator refuses it (`tools/load-generator`
 * `guardAwsResources`, whose checks are of its own environment variables, so only its rule is
 * shared here).
 */
const PRODUCTION = /spur-(prod|production)-/i;
/** A host that names a production environment, as a label or the start of one. */
const PRODUCTION_HOST = /(^|[.-])spur-(prod|production)([.-]|$)/i;

const hostOf = (value: string): string => {
  // `host:port` would parse as a URL whose scheme is the host.
  if (value.includes('://') && URL.canParse(value)) return new URL(value).hostname;
  return value.split(':')[0] ?? '';
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_REF =
  'a secret reference, { env: <NAME> } or { file: <absolute path> }, never a value';

/** `{ env }` or `{ file }` (WP-608f deliverable 1); the message never echoes what was given. */
const secretRef = z.unknown().transform((v, ctx): { env: string } | { file: string } => {
  const o = (v ?? {}) as Record<string, unknown>;
  const keys = typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.keys(o) : [];
  if (keys.length === 1 && typeof o.env === 'string' && ENV_NAME.test(o.env)) return { env: o.env };
  if (keys.length === 1 && typeof o.file === 'string') {
    if (isAbsolute(o.file)) return { file: o.file };
    ctx.addIssue({ code: 'custom', message: 'a secret file must be an absolute path' });
    return z.NEVER;
  }
  ctx.addIssue({ code: 'custom', message: SECRET_REF });
  return z.NEVER;
});

/** An S3 bucket name (lower case, 3 to 63 characters) and an AWS region. */
const bucketName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'an S3 bucket name such as spur-staging-twin');
const region = z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'an AWS region such as eu-west-1');
/** Where an S3 bucket is: read and written with the operator's default credentials (Q-884). */
const bucketShape = z.strictObject({ bucket: bucketName, region });

/** An S3 key prefix: empty, or relative segments ending in `/`, never `..`. */
const keyPrefix = z
  .string()
  .max(512)
  .regex(/^(?:[A-Za-z0-9!_.*'()-]+\/)*$/, 'a key prefix such as holdout/drop/')
  .refine((v) => !v.split('/').includes('..'), { error: 'a key prefix without ..' });

/**
 * The `as2` twin (WP-608h, CR-065 section 3, Q-884): Spur's AS2 server and the partner side a
 * human provisions once per environment. Ids only; Transfer Family holds the certificates.
 */
const as2Shape = z.strictObject({
  region,
  /** Spur's Transfer Family server: `{twin.serverId}`, where scenario agreements are made. */
  serverId: as2ServerIdSchema,
  /** The partner twin's connector that sends to Spur's server (inbound drops). */
  partnerConnectorId: as2ConnectorIdSchema,
  /** Spur's connector to the partner twin's AS2 server: `{twin.connectorId}`. */
  spurConnectorId: as2ConnectorIdSchema,
  /** The profiles of each scenario agreement: Spur's own station and the partner twin's. */
  localProfileId: as2ProfileIdSchema,
  partnerProfileId: as2ProfileIdSchema,
  /** The inbox access role agreements write with (`spur-<env>-transfer-access`). */
  accessRoleArn: z
    .string()
    .regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}$/, 'an IAM role ARN'),
  /** The payload bucket that holds the tenants' inboxes (`t/<tenantId>/inbox/<channelId>/`). */
  inboxBucket: bucketName,
  /** Where the runner puts inbound files for the partner connector to send. */
  dropBucket: bucketName,
  dropPrefix: keyPrefix.default(''),
  /** Where the partner twin's AS2 server stores what Spur sends it. */
  receivedBucket: bucketName,
  receivedPrefix: keyPrefix.default(''),
});

const host = z.string().regex(/^[A-Za-z0-9.-]{1,253}$/, 'a host name or IPv4 address');
const port = z.number().int().min(1).max(65_535);
export const pem = z
  .string()
  .max(65_536)
  .regex(/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/, {
    error: 'a PEM certificate',
  });

/**
 * One twin's values for the CR-065 tokens: where the product reaches it (`host`, `port`), where
 * the runner does when that differs (Q-881), the account and its password reference.
 */
const twinShape = {
  host: host.optional(),
  port: port.optional(),
  runnerHost: host.optional(),
  runnerPort: port.optional(),
  username: z.string().min(1).max(255).optional(),
  password: secretRef.optional(),
};

const configShape = z.strictObject({
  /** The environment the runner targets: `staging` (default) or `test`; never production. */
  env: z.enum(['test', 'staging']).default('staging'),
  /** The staging API's GraphQL endpoint. */
  apiUrl: endpoint('the GraphQL endpoint'),
  /** Base of the inbound HTTP routes (`/inbound/...`); default the origin of `apiUrl`. */
  inboundUrl: endpoint('the inbound HTTP base').optional(),
  /** The `migrate` function that runs `create-tenant` (Q-698), invoked with the operator's role. */
  migrate: z.strictObject({
    functionName: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/, 'a Lambda function name such as spur-staging-migrate'),
    region,
  }),
  /** The staging runner user's verified email; it becomes each scenario tenant's admin. */
  runnerEmail: z.email().max(254),
  /**
   * The staging payload bucket, where `expect.archives` reads the scenario tenant's archive
   * prefix only, read-only (CR-065 decision point 3, WP-608g). Without it archives cannot be read.
   */
  archives: bucketShape.optional(),
  /**
   * Twin endpoints by kind. sftp, ftp and ftps twins are reached at the host the channel names;
   * without `as2`, a scenario naming an `as2` channel fails its setup (WP-608h).
   */
  twins: z.strictObject({
    sftp: z
      .strictObject({
        ...twinShape,
        hostKeys: z.array(hostKeyFingerprintSchema).min(1).max(16).optional(),
      })
      .optional(),
    ftp: z.strictObject(twinShape).optional(),
    ftps: z.strictObject({ ...twinShape, caCertificate: pem.optional() }).optional(),
    /**
     * The twin bucket of `s3` channels, `{twin.bucket}` and `{twin.region}` (WP-608g), and the
     * keys of the IAM principal limited to it, `{twin.accessKeyId}` and `{twin.secretAccessKey}`,
     * as references (CR-065 Amendment 1, WP-608i): both or neither.
     */
    s3: z
      .strictObject({
        ...bucketShape.shape,
        accessKeyId: secretRef.optional(),
        secretAccessKey: secretRef.optional(),
      })
      .optional(),
    /** The AS2 partner twin in Transfer Family (WP-608h). */
    as2: as2Shape.optional(),
    /** The partner-simulator HTTP twin of `http-in` and `http-out` channels. */
    http: z.strictObject({ url: endpoint('the partner simulator') }).optional(),
    /** Mailpit's API, where the runner reads `smtp` channels, and the SMTP server's values. */
    smtp: z
      .strictObject({
        apiUrl: endpoint('the Mailpit API'),
        ...twinShape,
        caCertificate: pem.optional(),
      })
      .optional(),
    /**
     * `host:port` of the IMAPS endpoint where the runner reads the mailboxes of `pop3` channels,
     * and the mail server's values for `imap` (`port`) and `pop3` (`pop3Port`) channels.
     */
    mailbox: z
      .strictObject({
        imaps: z.string().regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, 'host:port'),
        ...twinShape,
        // Q-892 point 1: one mail server has an IMAPS and a POP3S port.
        pop3Port: port.optional(),
        caCertificate: pem.optional(),
      })
      .optional(),
  }),
});

export const awsTargetConfigSchema = configShape.superRefine((config, ctx) => {
  const refuse = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  const { functionName } = config.migrate;
  if (PRODUCTION.test(functionName)) {
    refuse(['migrate', 'functionName'], 'names a production function; never production (Q-690)');
  } else if (!functionName.startsWith(`spur-${config.env}-`)) {
    refuse(
      ['migrate', 'functionName'],
      `is not a spur-${config.env}-… function of env ${config.env}`,
    );
  }
  const hosts: [(string | number)[], string | undefined][] = [
    [['apiUrl'], config.apiUrl],
    [['inboundUrl'], config.inboundUrl],
    [['twins', 'http', 'url'], config.twins.http?.url],
    [['twins', 'smtp', 'apiUrl'], config.twins.smtp?.apiUrl],
    [['twins', 'mailbox', 'imaps'], config.twins.mailbox?.imaps],
  ];
  // WP-608f: every twin host the runner or the product would reach.
  for (const type of ['sftp', 'ftp', 'ftps', 'smtp', 'mailbox'] as const) {
    const twin = config.twins[type];
    hosts.push(
      [['twins', type, 'host'], twin?.host],
      [['twins', type, 'runnerHost'], twin?.runnerHost],
    );
  }
  // WP-608g: the buckets the operator's credentials reach.
  for (const [path, bucket] of [
    [['archives', 'bucket'], config.archives?.bucket],
    [['twins', 's3', 'bucket'], config.twins.s3?.bucket],
    // WP-608h: the as2 twin's buckets.
    [['twins', 'as2', 'inboxBucket'], config.twins.as2?.inboxBucket],
    [['twins', 'as2', 'dropBucket'], config.twins.as2?.dropBucket],
    [['twins', 'as2', 'receivedBucket'], config.twins.as2?.receivedBucket],
  ] as const) {
    if (bucket !== undefined && (PRODUCTION.test(bucket) || PRODUCTION_HOST.test(bucket))) {
      refuse([...path], 'names a production bucket; never production (Q-690)');
    }
  }
  // CR-065 Amendment 1: the s3 adapter refuses half a pair, so the config does too.
  const s3 = config.twins.s3;
  if (s3 !== undefined && (s3.accessKeyId === undefined) !== (s3.secretAccessKey === undefined)) {
    refuse(['twins', 's3'], 'accessKeyId and secretAccessKey are given together or not at all');
  }
  const role = config.twins.as2?.accessRoleArn;
  if (role !== undefined && PRODUCTION.test(role.slice(role.indexOf(':role/') + 6))) {
    refuse(['twins', 'as2', 'accessRoleArn'], 'names a production role; never production (Q-690)');
  }
  for (const [path, value] of hosts) {
    if (value !== undefined && PRODUCTION_HOST.test(hostOf(value))) {
      refuse(path, 'names a production host; never production (Q-690)');
    }
  }
});

export type AwsTargetConfig = z.infer<typeof awsTargetConfigSchema>;

/**
 * Parses and checks a config's text (YAML, which JSON is a subset of). A usage error names each
 * field and its problem, never a value.
 */
export function parseTargetConfig(
  text: string,
  environment: Record<string, string | undefined> = {},
): AwsTargetConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    throw new UsageError('The target config is not valid YAML or JSON');
  }
  const parsed = awsTargetConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => {
      const at = i.path.join('.') || 'config';
      return i.code === 'unrecognized_keys'
        ? `${at}: ${i.keys.join(', ')} not allowed`
        : `${at}: ${i.message}`;
    });
    throw new UsageError(`Invalid target config: ${problems.join('; ')}`);
  }
  // As WP-608's guard: a declared SPUR_ENV must be the config's environment.
  const declared = environment.SPUR_ENV;
  if (declared !== undefined && declared !== '' && declared !== parsed.data.env) {
    const which = /^prod/i.test(declared) ? 'production' : 'another environment';
    throw new UsageError(
      `Refused: SPUR_ENV is ${which}, the target config is env ${parsed.data.env}; never production (Q-690)`,
    );
  }
  return parsed.data;
}

/** Reads and checks `--target-config <file>` (WP-608d AC4). */
export async function loadTargetConfig(
  path: string,
  environment: Record<string, string | undefined> = {},
): Promise<AwsTargetConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new UsageError('The target config file cannot be read');
  }
  return parseTargetConfig(text, environment);
}
