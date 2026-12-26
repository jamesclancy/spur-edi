// Entry point of the `migrate` Lambda (WP-606, section 16): forward-only migrations as the owner
// role, the spur_app password, and the search index template and ISM policy, before new code is
// switched in. The deploy workflow invokes it with `{ "command": "migrate" }`. An operator
// invokes it with `{ "command": "create-tenant", ... }` to make a tenant and its first admin
// (WP-606b, Q-698): `spur admin create-tenant`.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import {
  awsAdapterEnvSchema,
  bootstrapSearchIndex,
  type DatabaseUrlOptions,
  databaseUrlFromSecret,
  invalidateDatabaseUrl,
  isSdkEndpointVariable,
  type OpenSearchTransport,
  openSearchTransport,
  type SearchBootstrapOptions,
} from '@spur/adapters-aws';
import { type Logger, SystemClock } from '@spur/adapters-local';
import {
  type CreateTenantInput,
  type CreateTenantResult,
  connectionConfigFor,
  createDbClient,
  createTenantWithAdmin,
  type Database,
  databaseOn,
  type Migration,
  maskEmail,
  migrateUp,
  migrationStatus,
  parseCreateTenantInput,
  type Queryable,
} from '@spur/db';
import { SpurError } from '@spur/domain';
import { INDEX_TEMPLATE_NAME, ISM_POLICY_ID } from '@spur/search';
import { z } from 'zod';
import { stdoutLog } from '../stdout.ts';

/** The application role the migrations grant to (packages/db, Q-692). */
const APP_ROLE = 'spur_app';

const secretArn = z.string().regex(/^arn:aws[a-z-]*:secretsmanager:/, 'Not a secret ARN');

// Q-780: a narrow environment and its own parse, so the migrate stack needs no code stack.
/**
 * The migrate function's environment (Q-780): the region and search endpoint as the `aws`
 * adapter set validates them, the two database secrets, the cluster writer and the CA file.
 */
const migrateEnvSchema = z.object({
  SPUR_RUNTIME: z.literal('aws'),
  SPUR_AWS_REGION: awsAdapterEnvSchema.shape.SPUR_AWS_REGION,
  SPUR_OPENSEARCH_URL: awsAdapterEnvSchema.shape.SPUR_OPENSEARCH_URL,
  /** The owner role's secret (`spur/<env>/db/owner`): the migrations run as the owner. */
  SPUR_DATABASE_OWNER_SECRET_ARN: secretArn,
  /** The application role's secret (`spur/<env>/db/app`): its password is set from it. */
  SPUR_DATABASE_APP_SECRET_ARN: secretArn,
  /** The cluster writer: the advisory lock needs one stable session, so not RDS Proxy. */
  SPUR_DATABASE_HOST: z.string().min(1).max(253),
  /** The CA bundle the server certificate is verified against (P6 note 2). */
  SPUR_DATABASE_CA_FILE: z.string().startsWith('/'),
});
type MigrateEnv = z.infer<typeof migrateEnvSchema>;

/** Variables that would send a client elsewhere or carry credentials (section 4, Q-692). */
const REFUSED = new Set([
  'SPUR_DATABASE_URL',
  'SPUR_AWS_ACCESS_KEY_ID',
  'SPUR_AWS_SECRET_ACCESS_KEY',
  'SPUR_S3_FORCE_PATH_STYLE',
]);
const refused = (name: string): boolean =>
  isSdkEndpointVariable(name) || REFUSED.has(name) || /^SPUR_[A-Z0-9_]*_ENDPOINT$/.test(name);

/**
 * Checks the environment by names and paths only, never values. An `AWS_ENDPOINT_URL*` override
 * is refused here, before any secret is read (section 4).
 */
function parseMigrateEnv(source: Record<string, string | undefined>): MigrateEnv {
  const problems = Object.keys(source)
    .filter((name) => source[name] !== undefined && refused(name))
    .sort()
    .map((name) => `${name}: Not allowed in the migrate function`);
  const parsed = migrateEnvSchema.safeParse(source);
  if (!parsed.success) {
    problems.push(...parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  if (!parsed.success || problems.length > 0) {
    throw new SpurError('CONFIG_INVALID', `Invalid migrate environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  return parsed.data;
}

const migrateEventSchema = z
  .object({ command: z.literal('migrate').default('migrate') })
  .strict()
  .optional();

type MigrateEvent = { command: 'migrate' } | { command: 'create-tenant'; input: CreateTenantInput };

/**
 * The two commands (Q-698: no other is added). Checked before any secret is read; an error names
 * fields only, never values (the email is personal data).
 */
function parseEvent(event: unknown): MigrateEvent {
  if (
    typeof event === 'object' &&
    event !== null &&
    (event as { command?: unknown }).command === 'create-tenant'
  ) {
    const { command: _, ...input } = event as Record<string, unknown>;
    return { command: 'create-tenant', input: parseCreateTenantInput(input) };
  }
  const parsed = migrateEventSchema.safeParse(event ?? undefined);
  if (parsed.success) return { command: 'migrate' };
  const fields = parsed.error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : [i.path.join('.')],
  );
  throw new SpurError(
    'CONFIG_INVALID',
    'The migrate event takes { "command": "migrate" } or { "command": "create-tenant", ... }',
    { details: { fields: [...new Set(fields)].sort() } },
  );
}

/** One database session: the advisory lock and each migration's transaction need it. */
export interface MigrateConnection {
  client: Queryable;
  /** Drizzle on the same session, for the tenant bootstrap; set by `openMigrateConnection`. */
  db?: Database;
  close(): Promise<void>;
}

export interface MigrateResult {
  command: 'migrate';
  /** The migrations this invocation applied, in order; empty when up to date (REQ-DB-007). */
  applied: string[];
  /** What the search bootstrap installed (REQ-SRCH-002). */
  search: { indexTemplate: string; ismPolicy: string };
}

/** What `create-tenant` returns (Q-698); `apiKey` only on the call that made it. */
export interface CreateTenantCommandResult extends CreateTenantResult {
  command: 'create-tenant';
}

/** The handler: `create-tenant` returns the bootstrap result, anything else the migrate one. */
export interface MigrateHandler {
  (event: { command: 'create-tenant' }): Promise<CreateTenantCommandResult>;
  (event?: unknown): Promise<MigrateResult>;
}

export interface MigrateHandlerOptions {
  logger?: Logger;
  /** The Secrets Manager client of `databaseUrlFromSecret`; default the SDK's. */
  secrets?: DatabaseUrlOptions['client'];
  /** Opens the session from the checked connection config; default `openMigrateConnection`. */
  connect?: (config: { connectionString: string; ssl?: true }) => Promise<MigrateConnection>;
  /** The OpenSearch transport; default SigV4-signed for the region (ADR-005). */
  transport?: OpenSearchTransport;
  search?: SearchBootstrapOptions;
  /** The migrations; default the ones shipped next to the bundle (packages/db). */
  migrations?: Migration[];
  /** The tenant bootstrap on the owner session; default `createTenantWithAdmin` (WP-606b). */
  createTenant?: (
    session: MigrateConnection,
    input: CreateTenantInput,
  ) => Promise<CreateTenantResult>;
}

/** `createTenantWithAdmin` on the session's Drizzle client. */
const createTenantOnSession = (session: MigrateConnection, input: CreateTenantInput) => {
  if (session.db === undefined) {
    throw new SpurError('INTERNAL', 'The migrate session has no database client');
  }
  return createTenantWithAdmin(session.db, input, { clock: new SystemClock() });
};

/** One session from a pool of one, closed with the pool. */
export async function openMigrateConnection(config: {
  connectionString: string;
  ssl?: true;
}): Promise<MigrateConnection> {
  const db = createDbClient({ ...config, max: 1, applicationName: 'spur-migrate' });
  try {
    const session = await db.pool.connect();
    return {
      client: session,
      db: databaseOn(session),
      close: async () => {
        session.release();
        await db.close();
      },
    };
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

const SCRAM_ITERATIONS = 4096;

/**
 * A PostgreSQL SCRAM-SHA-256 verifier (`SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>`,
 * RFC 5802 and RFC 7677). `ALTER ROLE … PASSWORD` stores it as it is, so the plain password never
 * reaches the server, where a statement log could keep it. Generated secrets are printable ASCII,
 * which SASLprep leaves unchanged.
 */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations = SCRAM_ITERATIONS,
): string {
  const salted = pbkdf2Sync(password.normalize('NFKC'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * spur_app's own attributes, and the roles it is a member of, directly or through other roles
 * (`pg_has_role … 'MEMBER'`), that would let it step around row-level security with `SET ROLE`:
 * the table owner spur_owner, rds_superuser, and any role with SUPERUSER, BYPASSRLS or CREATEROLE.
 */
const PRIVILEGE_QUERY = `SELECT a.rolsuper, a.rolbypassrls, a.rolcreaterole,
  ARRAY(
    SELECT r.rolname::text FROM pg_roles r
    WHERE r.oid <> a.oid
      AND pg_has_role(a.oid, r.oid, 'MEMBER')
      AND (r.rolname IN ('spur_owner', 'rds_superuser') OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole)
    ORDER BY 1
  ) AS risky
FROM pg_roles a WHERE a.rolname = $1`;

const VERIFIER = /^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

/**
 * Creates spur_app if it does not exist (Aurora has only the master user, spur_owner) with the
 * defaults: no superuser, no BYPASSRLS. Then sets its password from the app secret, and checks
 * that it still cannot bypass row-level security, itself or through a role it is a member of
 * (REQ-SEC-001). The defaults are not restated:
 * only a superuser may name those attributes, and Aurora's master user is not one.
 */
async function ensureAppRole(client: Queryable, password: string): Promise<void> {
  await client.query(`DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    CREATE ROLE ${APP_ROLE} LOGIN;
  END IF;
END $$`);
  const verifier = scramSha256Verifier(password);
  if (!VERIFIER.test(verifier)) throw new SpurError('INTERNAL', 'Bad password verifier');
  await client.query(`ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD '${verifier}'`);
  await checkAppRole(client);
}

/**
 * Throws unless spur_app exists and cannot bypass row-level security, itself or through a role
 * it is a member of (REQ-SEC-001). Reads only.
 */
async function checkAppRole(client: Queryable): Promise<void> {
  const { rows } = await client.query<{
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    risky: string[];
  }>(PRIVILEGE_QUERY, [APP_ROLE]);
  const flags = rows[0];
  if (
    flags === undefined ||
    flags.rolsuper ||
    flags.rolbypassrls ||
    flags.rolcreaterole ||
    flags.risky.length > 0
  ) {
    throw new SpurError(
      'INTERNAL',
      `${APP_ROLE} must not be a superuser, bypass RLS, create roles or be a member of a role that can`,
      { details: { role: APP_ROLE, memberOf: flags?.risky ?? [] } },
    );
  }
}

/** The user and password of a URL built by `databaseUrlFromSecret`; never logged. */
function credentialsOf(url: string): { user: string; password: string } {
  const parsed = new URL(url);
  return {
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

/**
 * The `migrate` handler (WP-606 deliverable 1). Creating it checks the environment, so a bad
 * variable fails before any secret is read. Each invocation reads the owner and app secrets,
 * connects as the owner to the cluster writer with `sslmode=verify-full` (`connectionConfigFor`
 * checks it again), sets spur_app's password, applies the pending migrations under the advisory
 * lock, then installs the index template and ISM policy. Re-running applies nothing
 * (REQ-DB-007). Neither URL nor any password is logged or returned (Q-692).
 */
export function createMigrateHandler(
  source: Record<string, string | undefined>,
  options: MigrateHandlerOptions = {},
): MigrateHandler {
  const env = parseMigrateEnv(source);
  const logger = options.logger ?? stdoutLog;
  const connect = options.connect ?? openMigrateConnection;
  const urlOptions: DatabaseUrlOptions = {
    region: env.SPUR_AWS_REGION,
    logger,
    ...(options.secrets === undefined ? {} : { client: options.secrets }),
    sslRootCert: env.SPUR_DATABASE_CA_FILE,
  };
  let transport = options.transport;
  const createTenant = options.createTenant ?? createTenantOnSession;

  /**
   * `create-tenant` (WP-606b, Q-698): as the owner, over the same verify-full connection, once
   * spur_app is checked and every shipped migration is applied. It sets no password and
   * migrates nothing. The email is logged masked; the API key is returned, never logged.
   */
  const runCreateTenant = async (input: CreateTenantInput): Promise<CreateTenantCommandResult> => {
    invalidateDatabaseUrl(env.SPUR_DATABASE_OWNER_SECRET_ARN, env.SPUR_DATABASE_HOST, urlOptions);
    const ownerUrl = await databaseUrlFromSecret(
      env.SPUR_DATABASE_OWNER_SECRET_ARN,
      env.SPUR_DATABASE_HOST,
      urlOptions,
    );
    const config = connectionConfigFor('aws', ownerUrl, 'SPUR_DATABASE_OWNER_SECRET_ARN');
    logger.info('migrate.create_tenant.start', {
      slug: input.slug,
      adminEmail: maskEmail(input.adminEmail),
      apiKeyRequested: input.apiKeyName !== undefined,
    });
    const session = await connect(config);
    let result: CreateTenantResult;
    try {
      await checkAppRole(session.client);
      const pending = (await migrationStatus(session.client, options.migrations))
        .filter((m) => !m.applied)
        .map((m) => m.id);
      if (pending.length > 0) {
        throw new SpurError('CONFLICT', 'Migrations are pending: run migrate first', {
          details: { pending },
        });
      }
      result = await createTenant(session, input);
    } finally {
      await session.close();
    }
    logger.info('migrate.create_tenant.done', {
      tenantId: result.tenantId,
      slug: result.slug,
      created: result.created,
      adminAssigned: result.adminAssigned,
      apiKeyCreated: result.apiKey !== undefined,
    });
    return { command: 'create-tenant', ...result };
  };

  const run = async (event: unknown): Promise<MigrateResult | CreateTenantCommandResult> => {
    const parsed = parseEvent(event);
    if (parsed.command === 'create-tenant') return runCreateTenant(parsed.input);
    const host = env.SPUR_DATABASE_HOST;
    // Read both secrets afresh each time: a warm container must not set an old app password.
    for (const arn of [env.SPUR_DATABASE_OWNER_SECRET_ARN, env.SPUR_DATABASE_APP_SECRET_ARN]) {
      invalidateDatabaseUrl(arn, host, urlOptions);
    }
    const ownerUrl = await databaseUrlFromSecret(
      env.SPUR_DATABASE_OWNER_SECRET_ARN,
      host,
      urlOptions,
    );
    const app = credentialsOf(
      await databaseUrlFromSecret(env.SPUR_DATABASE_APP_SECRET_ARN, host, urlOptions),
    );
    if (app.user !== APP_ROLE) {
      // Setting another role's password, the owner's above all, would lock the deployment out.
      throw new SpurError('CONFIG_INVALID', `The app secret must name the ${APP_ROLE} role`, {
        details: { secretArn: env.SPUR_DATABASE_APP_SECRET_ARN },
      });
    }
    const config = connectionConfigFor('aws', ownerUrl, 'SPUR_DATABASE_OWNER_SECRET_ARN');

    logger.info('migrate.start', { host });
    const session = await connect(config);
    let applied: string[];
    try {
      await ensureAppRole(session.client, app.password);
      logger.info('migrate.app_role_ready', { role: APP_ROLE });
      applied = await migrateUp(session.client, options.migrations);
    } finally {
      await session.close();
    }
    logger.info('migrate.applied', { count: applied.length, migrations: applied });

    transport ??= openSearchTransport(env.SPUR_OPENSEARCH_URL, {
      sigv4: { region: env.SPUR_AWS_REGION },
    });
    await bootstrapSearchIndex(transport, options.search);
    logger.info('migrate.search_ready', {
      indexTemplate: INDEX_TEMPLATE_NAME,
      ismPolicy: ISM_POLICY_ID,
    });
    return {
      command: 'migrate',
      applied,
      search: { indexTemplate: INDEX_TEMPLATE_NAME, ismPolicy: ISM_POLICY_ID },
    };
  };
  return run as MigrateHandler;
}

let entry: MigrateHandler | undefined;

/** The Lambda handler: built from `process.env` on the first invocation of the container. */
export const handler = (event: unknown): Promise<MigrateResult | CreateTenantCommandResult> => {
  entry ??= createMigrateHandler(process.env);
  return entry(event);
};
