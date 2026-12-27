import { parseArgs } from 'node:util';
import { createTenantInputSchema, tenantSlugSchema } from '@spur/db';
import { z } from 'zod';
import type { CliIo, OperatorInvoke } from './main.ts';

// `spur admin create-tenant` (WP-606b, Q-698): makes a tenant and its first admin in an AWS
// environment through the `migrate` function, with the operator's own AWS credentials (the
// default chain). Exit codes: 0 ok, 1 the request was refused, 2 usage.
// `spur admin recompile-mappings` (WP-721) prints the function's stored-script check of a tenant
// and exits 1 when a version differs (or the request was refused), 0 when none does.

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

export const ADMIN_USAGE = `Usage: spur admin create-tenant --env <name> --slug <slug> --name <name>
         --admin-email <email> [--api-key-name <name>] [--region <region>]
       spur admin recompile-mappings --env <name> --tenant <id> [--region <region>]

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

recompile-mappings compiles every mapping version of the tenant <id> again from its source
and lists each version whose stored script differs; it changes no version. Exit codes:
0 no version differs, 1 a version differs or the request was refused, 2 usage error.

  --tenant <id>           the tenant id (a UUID)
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

const RECOMPILE_OPTIONS = {
  env: { type: 'string' },
  tenant: { type: 'string' },
  region: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `recompile-mappings` answer (WP-721); ids and reason codes only, never a source. */
const recompileResultSchema = z.object({
  command: z.literal('recompile-mappings'),
  checked: z.number().int().nonnegative(),
  differing: z.array(
    z.object({
      tenantId: z.uuid(),
      mappingId: z.uuid(),
      versionId: z.uuid(),
      reason: z.string().regex(/^[a-z-]{1,40}$/),
    }),
  ),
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

function parseRecompile(argv: string[]) {
  let parsed: ReturnType<
    typeof parseArgs<{ options: typeof RECOMPILE_OPTIONS; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({
      args: argv,
      options: RECOMPILE_OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true as const };
  if (positionals.length > 0) throw new UsageError(`unexpected argument ${positionals[0]}`);
  const missing = (['env', 'tenant'] as const).filter((f) => values[f] === undefined);
  if (missing.length > 0)
    throw new UsageError(`missing ${missing.map((f) => `--${f}`).join(', ')}`);
  const env = String(values.env);
  if (!ENV_NAME.test(env)) throw new UsageError('--env must be a lower-case environment name');
  // Q-920: a tenant is required.
  const tenantId = String(values.tenant);
  if (!UUID.test(tenantId)) throw new UsageError('--tenant must be a tenant id (a UUID)');
  if (values.region !== undefined && !REGION.test(values.region)) {
    throw new UsageError('--region must be an AWS region such as eu-west-1');
  }
  return { help: false as const, env, region: values.region, tenantId: tenantId.toLowerCase() };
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
  if (command === 'recompile-mappings') return recompileCommand(rest, io);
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

  const body = await invokeMigrate(
    io,
    'create-tenant',
    args,
    JSON.stringify({ command: 'create-tenant', ...args.input }),
  );
  if (body === REFUSED) return EXIT_FAILED;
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

/** The function answered with an error, or the call was refused; already reported. */
const REFUSED = Symbol('refused');

/** Invokes `spur-<env>-migrate` and returns its parsed answer, or REFUSED once reported. */
async function invokeMigrate(
  io: CliIo,
  command: string,
  args: { env: string; region?: string | undefined },
  payload: string,
): Promise<unknown> {
  const invoke = io.operatorInvoke ?? defaultInvoke;
  let answer: { payload: string; functionError?: string | undefined };
  try {
    answer = await invoke({
      functionName: `spur-${args.env}-migrate`,
      payload,
      ...(args.region === undefined ? {} : { region: args.region }),
    });
  } catch (error) {
    // The AWS API refused the call (no credentials, no permission, no such function).
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`spur admin: the invoke was refused: ${name}: ${oneLine(message)}\n`);
    return REFUSED;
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
    io.stderr(`spur admin: ${command} was refused: ${reason}\n`);
    return REFUSED;
  }
  return body;
}

/** `spur admin recompile-mappings` (WP-721 deliverable 2). */
async function recompileCommand(argv: string[], io: CliIo): Promise<number> {
  let args: ReturnType<typeof parseRecompile>;
  try {
    args = parseRecompile(argv);
  } catch (error) {
    if (error instanceof UsageError) return usage(io, error.message);
    throw error;
  }
  if (args.help) {
    io.stdout(ADMIN_USAGE);
    return EXIT_OK;
  }
  const body = await invokeMigrate(
    io,
    'recompile-mappings',
    args,
    JSON.stringify({ command: 'recompile-mappings', tenantId: args.tenantId }),
  );
  if (body === REFUSED) return EXIT_FAILED;
  const result = recompileResultSchema.safeParse(body);
  if (!result.success) {
    io.stderr(
      'spur admin: the function answered with something other than a recompile-mappings result\n',
    );
    return EXIT_FAILED;
  }
  const { checked, differing } = result.data;
  const lines = [
    `checked: ${checked}`,
    `differing: ${differing.length}`,
    ...differing.map(
      (d) =>
        `tenantId=${d.tenantId} mappingId=${d.mappingId} versionId=${d.versionId} reason=${d.reason}`,
    ),
  ];
  io.stdout(`${lines.join('\n')}\n`);
  return differing.length === 0 ? EXIT_OK : EXIT_FAILED;
}
