import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { type Logger, silentLogger } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { awsFailure } from './aws-errors.ts';

/** The fields of an RDS database secret this helper reads (Q-692). */
const secretSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  port: z.coerce.number().int().min(1).max(65_535).optional(),
  dbname: z.string().min(1).optional(),
});

/** A DNS host name, such as the RDS Proxy endpoint. */
const hostSchema = z
  .string()
  .max(253)
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/,
  );

export interface DatabaseUrlOptions {
  /** The client that reads the secret; default one for `region` and the default chain. */
  client?: Pick<SecretsManagerClient, 'send'>;
  region?: string;
  /** Port when the secret names none; default 5432. */
  port?: number;
  /** Database when the secret names none; default `spur`. */
  database?: string;
  /** Path of the CA bundle node-postgres verifies the server with (P6 note 2). */
  sslRootCert?: string;
  logger?: Logger;
}

/**
 * One read per secret and host until invalidated (Q-692): a rotated secret is picked up through
 * `invalidateDatabaseUrl` or `openWithDatabaseSecret`. Failures are not kept.
 */
const cache = new Map<string, Promise<string>>();

const cacheKey = (secretArn: string, host: string, options: DatabaseUrlOptions): string =>
  JSON.stringify([secretArn, host, options.port, options.database, options.sslRootCert]);

/**
 * Drops the cached URL, so the next `databaseUrlFromSecret` reads the secret again: the hook a
 * pool calls when the database refuses the password after a rotation (Q-692).
 */
export function invalidateDatabaseUrl(
  secretArn: string,
  host: string,
  options: DatabaseUrlOptions = {},
): void {
  cache.delete(cacheKey(secretArn, host, options));
}

/** Postgres refused the login: `28P01` invalid password, `28000` invalid authorization. */
export function isDatabaseAuthFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '28P01' || code === '28000';
}

/**
 * Opens what needs the database (a pool, checked with one query) with the URL from the secret.
 * When the database refuses the login, as after a rotation, the cached URL is dropped, the
 * secret read once more and `open` called once more with the new URL (Q-692). Any other failure,
 * or a second refusal, is thrown as it is.
 */
export async function openWithDatabaseSecret<T>(
  secretArn: string,
  host: string,
  open: (url: string) => Promise<T>,
  options: DatabaseUrlOptions = {},
): Promise<T> {
  try {
    return await open(await databaseUrlFromSecret(secretArn, host, options));
  } catch (error) {
    if (!isDatabaseAuthFailure(error)) throw error;
    (options.logger ?? silentLogger).warn('database.secret_reread', { secretArn, host });
    invalidateDatabaseUrl(secretArn, host, options);
    return open(await databaseUrlFromSecret(secretArn, host, options));
  }
}

/**
 * The `postgres://` URL of the application role, built in memory from its Secrets Manager secret
 * (Q-692): `sslmode=verify-full`, so `connectionConfigFor('aws', url)` accepts it and the server
 * certificate is verified (REQ-SEC-004). The secret is read once per container and the URL kept
 * in memory until `invalidateDatabaseUrl` drops it; neither is logged nor written to the
 * environment. Errors name the field or the
 * service error, never a value.
 */
export function databaseUrlFromSecret(
  secretArn: string,
  host: string,
  options: DatabaseUrlOptions = {},
): Promise<string> {
  if (!hostSchema.safeParse(host).success) {
    return Promise.reject(
      new SpurError('CONFIG_INVALID', 'The database host is not a host name', {
        details: { variable: 'host' },
      }),
    );
  }
  const key = cacheKey(secretArn, host, options);
  let url = cache.get(key);
  if (url === undefined) {
    url = build(secretArn, host, options);
    cache.set(key, url);
    url.catch(() => cache.delete(key));
  }
  return url;
}

async function build(secretArn: string, host: string, options: DatabaseUrlOptions) {
  const logger = options.logger ?? silentLogger;
  const client =
    options.client ??
    new SecretsManagerClient(options.region === undefined ? {} : { region: options.region });
  let text: string | undefined;
  try {
    const output = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
    text = output.SecretString;
  } catch (error) {
    throw awsFailure('Secrets Manager', 'read database secret', error, { secretArn });
  }
  let value: unknown;
  try {
    value = JSON.parse(text ?? '');
  } catch {
    value = undefined;
  }
  const parsed = secretSchema.safeParse(value);
  if (!parsed.success) {
    // Paths only: the issues of a secret could quote it.
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || 'secret'))];
    throw new SpurError('CONFIG_INVALID', `The database secret is missing ${fields.join(', ')}`, {
      details: { secretArn, fields },
    });
  }
  const secret = parsed.data;
  const port = secret.port ?? options.port ?? 5432;
  const database = secret.dbname ?? options.database ?? 'spur';
  const query = new URLSearchParams({ sslmode: 'verify-full' });
  if (options.sslRootCert !== undefined) query.set('sslrootcert', options.sslRootCert);
  const user = encodeURIComponent(secret.username);
  const password = encodeURIComponent(secret.password);
  logger.info('database.secret_read', { secretArn, host, port });
  return `postgres://${user}:${password}@${host}:${port}/${encodeURIComponent(database)}?${query}`;
}
