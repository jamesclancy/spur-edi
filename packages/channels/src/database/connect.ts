import { SpurError } from '@spur/domain';
import { connectEach, connectTargets, type DestinationOptions } from '../destination/index.ts';
import type { Secrets } from '../types.ts';
import type { DatabaseDialect, DatabaseDialectName, DatabaseSession } from './dialect.ts';
import { mssqlDialect } from './mssql.ts';
import { mysqlDialect } from './mysql.ts';
import { pgDialect } from './pg.ts';
import type { DatabaseConnectionSettings } from './settings.ts';

/** Default document cap: the 50 MB file size cap of NFR-06. */
export const DEFAULT_MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

export interface DatabaseAdapterOptions extends DestinationOptions {
  /**
   * Refuses a connection without verified TLS (REQ-SEC-004): at save, `tls: false` is a field
   * error, and at connect it is CHANNEL_AUTH. Default: on exactly when the destination policy is
   * enforced, that is under runtime `aws`.
   */
  requireTls?: boolean;
  /** The file size cap an inbound document stays under (NFR-06); `maxFileBytesFrom(env)`. */
  maxDocumentBytes?: number;
  /** Dialects by name; tests replace them. Default: `pg`, `mysql2` and `mssql` dialects. */
  dialects?: Partial<Record<DatabaseDialectName, DatabaseDialect>>;
}

export const requiresTls = (options: DatabaseAdapterOptions): boolean =>
  options.requireTls ?? options.destinations.enforce;

const DIALECTS: Record<string, DatabaseDialect> = {
  postgres: pgDialect,
  mysql: mysqlDialect,
  mssql: mssqlDialect,
};

export function dialectOf(
  options: DatabaseAdapterOptions,
  name: DatabaseDialectName,
): DatabaseDialect {
  const dialect =
    options.dialects?.[name] ?? (Object.hasOwn(DIALECTS, name) ? DIALECTS[name] : undefined);
  if (dialect === undefined) {
    throw new SpurError('CONFIG_INVALID', 'Unknown database dialect', {
      details: { dialect: name },
    });
  }
  return dialect;
}

/**
 * Opens a session behind the destination policy (REQ-SEC-012, REQ-CH-013): the host is
 * resolved and every address checked before any connection, then the checked addresses are
 * tried in order within the connect timeout. TLS verifies the configured host name (REQ-SEC-004).
 */
export async function openSession(
  options: DatabaseAdapterOptions,
  s: DatabaseConnectionSettings,
  secrets: Secrets,
  signal?: AbortSignal,
): Promise<{ session: DatabaseSession; dialect: DatabaseDialect }> {
  const dialect = dialectOf(options, s.dialect);
  if (!s.tls && requiresTls(options)) {
    throw new SpurError('CHANNEL_AUTH', 'The database server must offer verified TLS', {
      details: { failure: 'tls-required' },
    });
  }
  const targets = await connectTargets(options, s.host);
  const caCert = secrets.caCert;
  const session = await connectEach(
    targets,
    s.connectTimeoutMs,
    (target, remainingMs) =>
      dialect.connect({
        host: target.host,
        servername: target.servername,
        port: s.port ?? dialect.defaultPort,
        database: s.database,
        user: s.user,
        password: secrets.password ?? '',
        tls: s.tls ? (caCert === undefined ? {} : { ca: caCert }) : false,
        connectTimeoutMs: remainingMs,
        statementTimeoutMs: s.statementTimeoutMs,
        ...(signal === undefined ? {} : { signal }),
      }),
    signal === undefined ? {} : { signal },
  );
  return { session, dialect };
}

/** Runs `work` in a transaction on a fresh session, rolling back on failure, then closes. */
export async function inTransaction<T>(
  session: DatabaseSession,
  readOnly: boolean,
  work: () => Promise<T>,
): Promise<T> {
  try {
    await session.begin({ readOnly });
    let result: T;
    try {
      result = await work();
    } catch (error) {
      await session.rollback().catch(() => undefined);
      throw error;
    }
    await session.commit();
    return result;
  } finally {
    await session.close();
  }
}
