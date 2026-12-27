import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { isLocalEndpoint } from '../local/endpoint.ts';
import { UsageError } from '../manifest.ts';

// The `--target-config` file of `--target aws` (WP-608d deliverable 1): where the staging API,
// the migrate function and the twins are. It holds no secret: AWS credentials come from the
// operator's environment (the default chain) and each scenario's API key from create-tenant
// (Q-698), so every object is strict and a field such as `apiKey` or `password` is refused.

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

/** A twin kind reached through the channel's own settings, as the scenario binds them. */
const enabled = z.strictObject({});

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
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'an AWS region such as eu-west-1'),
  }),
  /** The staging runner user's verified email; it becomes each scenario tenant's admin. */
  runnerEmail: z.email().max(254),
  /**
   * Twin endpoints by kind. sftp, ftp and ftps twins are reached at the host the channel names;
   * s3 and the AS2 stub are local twins only, so a scenario naming one fails its setup.
   */
  twins: z.strictObject({
    sftp: enabled.optional(),
    ftp: enabled.optional(),
    ftps: enabled.optional(),
    /** The partner-simulator HTTP twin of `http-in` and `http-out` channels. */
    http: z.strictObject({ url: endpoint('the partner simulator') }).optional(),
    /** Mailpit's API, for `smtp` channels. */
    smtp: z.strictObject({ apiUrl: endpoint('the Mailpit API') }).optional(),
    /** `host:port` of the IMAPS endpoint of the mailboxes of `imap` and `pop3` channels. */
    mailbox: z
      .strictObject({ imaps: z.string().regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, 'host:port') })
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
