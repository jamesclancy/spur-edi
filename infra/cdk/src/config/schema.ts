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
    /** Stack termination protection (later stacks add database deletion protection). */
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
