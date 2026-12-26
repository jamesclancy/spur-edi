import { parseArgs } from 'node:util';
import { createTenantInputSchema, tenantSlugSchema } from '@spur/db';
import { z } from 'zod';
import type { CliIo, OperatorInvoke } from './main.ts';

// `spur admin create-tenant` (WP-606b, Q-698): makes a tenant and its first admin in an AWS
// environment through the `migrate` function, with the operator's own AWS credentials (the
// default chain). Exit codes: 0 ok, 1 the request was refused, 2 usage.

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

export const ADMIN_USAGE = `Usage: spur admin create-tenant --env <name> --slug <slug> --name <name>
         --admin-email <email> [--api-key-name <name>] [--region <region>]

Creates the tenant <slug> in the environment <name> by invoking its spur-<name>-migrate
function, with your AWS credentials (the default chain: AWS_PROFILE, environment, SSO).
A repeat with the same slug changes nothing. While the tenant has no admin, the user with
that verified email, once they have signed in, becomes its first admin; with --api-key-name
an admin API key is also made on that call only, and printed once, here, and never again.

Exit codes: 0 ok, 1 the request was refused, 2 usage error.

Options:
  --env <name>            the environment, such as staging
  --slug <slug>           the tenant slug: 2 to 63 of a-z, 0-9 and -, starting with a letter
  --name <name>           the tenant's display name
  --admin-email <email>   the verified email of the first admin
  --api-key-name <name>   also make an admin API key with this name
  --region <region>       the AWS region; default from your AWS configuration
  -h, --help              show this help
`;

const OPTIONS = {
  env: { type: 'string' },
  slug: { type: 'string' },
  name: { type: 'string' },
  'admin-email': { type: 'string' },
  'api-key-name': { type: 'string' },
  region: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

const REQUIRED = ['env', 'slug', 'name', 'admin-email'] as const;
const ENV_NAME = /^[a-z][a-z0-9]{0,15}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;

/** The function's answer (REQ-CON-003): it comes from outside this process. */
const resultSchema = z.object({
  command: z.literal('create-tenant'),
  tenantId: z.uuid(),
  slug: tenantSlugSchema,
  created: z.boolean(),
  adminAssigned: z.boolean(),
  apiKey: z
    .string()
    .regex(/^spur_[A-Za-z0-9_-]+$/)
    .optional(),
});

/** A Lambda error answer: `errorMessage` is the function's message. */
const functionErrorSchema = z.object({
  errorType: z.string().optional(),
  errorMessage: z.string(),
});

class UsageError extends Error {}

function usage(io: CliIo, message: string): number {
  io.stderr(`spur admin: ${message}\n\n${ADMIN_USAGE}`);
  return EXIT_USAGE;
}

/** Only the first line, and never more than a few hundred characters, of a remote message. */
const oneLine = (text: string) => (text.split('\n')[0] ?? '').slice(0, 500);

function parse(argv: string[]) {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true as const };
  if (positionals.length > 0) throw new UsageError(`unexpected argument ${positionals[0]}`);
  const missing = REQUIRED.filter((flag) => values[flag] === undefined).map((f) => `--${f}`);
  if (missing.length > 0) throw new UsageError(`missing ${missing.join(', ')}`);
  const env = String(values.env);
  if (!ENV_NAME.test(env)) throw new UsageError('--env must be a lower-case environment name');
  if (values.region !== undefined && !REGION.test(values.region)) {
    throw new UsageError('--region must be an AWS region such as eu-west-1');
  }
  const input = createTenantInputSchema.safeParse({
    slug: values.slug,
    name: values.name,
    adminEmail: values['admin-email'],
    ...(values['api-key-name'] === undefined ? {} : { apiKeyName: values['api-key-name'] }),
  });
  if (!input.success) {
    const flag: Record<string, string> = {
      slug: '--slug',
      name: '--name',
      adminEmail: '--admin-email',
      apiKeyName: '--api-key-name',
    };
    // Flags and messages only; the values stay out of the output.
    const problems = input.error.issues.map((i) => {
      const field = String(i.path[0] ?? '');
      return `${flag[field] ?? field}: ${i.message}`;
    });
    throw new UsageError(problems.join('; '));
  }
  return { help: false as const, env, region: values.region, input: input.data };
}

/** Loads the AWS SDK only when a request is sent, never for usage or --help. */
const defaultInvoke: OperatorInvoke = async ({ region, ...call }) => {
  const { createOperatorLambdaInvoke } = await import('@spur/adapters-aws');
  return createOperatorLambdaInvoke(region === undefined ? {} : { region })(call);
};

export async function adminCommand(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h') {
    io.stdout(ADMIN_USAGE);
    return EXIT_OK;
  }
  if (command !== 'create-tenant') {
    return usage(io, command === undefined ? 'missing command' : `unknown command ${command}`);
  }
  let args: ReturnType<typeof parse>;
  try {
    args = parse(rest);
  } catch (error) {
    if (error instanceof UsageError) return usage(io, error.message);
    throw error;
  }
  if (args.help) {
    io.stdout(ADMIN_USAGE);
    return EXIT_OK;
  }

  const invoke = io.operatorInvoke ?? defaultInvoke;
  let answer: { payload: string; functionError?: string | undefined };
  try {
    answer = await invoke({
      functionName: `spur-${args.env}-migrate`,
      payload: JSON.stringify({ command: 'create-tenant', ...args.input }),
      ...(args.region === undefined ? {} : { region: args.region }),
    });
  } catch (error) {
    // The AWS API refused the call (no credentials, no permission, no such function).
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`spur admin: the invoke was refused: ${name}: ${oneLine(message)}\n`);
    return EXIT_FAILED;
  }

  let body: unknown;
  try {
    body = JSON.parse(answer.payload);
  } catch {
    body = undefined;
  }
  if (answer.functionError !== undefined) {
    const failure = functionErrorSchema.safeParse(body);
    const reason = failure.success ? oneLine(failure.data.errorMessage) : answer.functionError;
    io.stderr(`spur admin: create-tenant was refused: ${reason}\n`);
    return EXIT_FAILED;
  }
  const result = resultSchema.safeParse(body);
  if (!result.success) {
    io.stderr(
      'spur admin: the function answered with something other than a create-tenant result\n',
    );
    if (args.input.apiKeyName !== undefined) {
      // The answer may have carried a key that is now lost: it is never shown again.
      io.stderr(
        `spur admin: an API key named "${args.input.apiKeyName}" may have been made; revoke it in the console (Settings, API keys)\n`,
      );
    }
    return EXIT_FAILED;
  }
  const r = result.data;
  const lines = [
    `tenantId: ${r.tenantId}`,
    `slug: ${r.slug}`,
    `created: ${r.created}`,
    `adminAssigned: ${r.adminAssigned}`,
    // REQ-SEC-005: shown once, to stdout only; the function keeps only its salted hash.
    ...(r.apiKey === undefined ? [] : [`apiKey: ${r.apiKey}`]),
  ];
  io.stdout(`${lines.join('\n')}\n`);
  if (!r.adminAssigned) {
    // Q-833: only the first admin is assigned, by this command.
    io.stderr(
      'spur admin: no admin was assigned: the tenant has an admin already, or no single user with that verified email has signed in (sign in once and run the command again)\n',
    );
    if (args.input.apiKeyName !== undefined) {
      io.stderr('spur admin: no API key was made: a key is made only with the first admin\n');
    }
  }
  return EXIT_OK;
}
