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

/** One read per secret and host for the life of the container (Q-692). Failures are not kept. */
const cache = new Map<string, Promise<string>>();

/**
 * The `postgres://` URL of the application role, built in memory from its Secrets Manager secret
 * (Q-692): `sslmode=verify-full`, so `connectionConfigFor('aws', url)` accepts it and the server
 * certificate is verified (REQ-SEC-004). The secret is read once per container and the URL kept
 * in memory; neither is logged nor written to the environment. Errors name the field or the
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
  const key = JSON.stringify([
    secretArn,
    host,
    options.port,
    options.database,
    options.sslRootCert,
  ]);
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
