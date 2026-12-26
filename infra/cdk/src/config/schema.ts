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
