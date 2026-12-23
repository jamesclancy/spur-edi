import { compileTenantConfig, publishTenantConfig } from '@spur/config-compiler';
import type { Database, TenantTx, TransactionRunner } from '@spur/db';
import { isSpurError } from '@spur/domain';
import { forbidden, type UserErrorShape } from '@spur/graphql';
import type { BlobStore, Clock, ConfigSnapshots } from '@spur/ports';

// Helpers the grammar, mapping and code list sources share (WP-503).

/** What a configuration change does to the snapshot besides writing rows (REQ-ARC-006). */
export interface ConfigPublisher {
  /** Compiles the tenant's configuration as `tx` sees it; throws CONFIG_INVALID. */
  compile(tx: TenantTx, tenantId: string): Promise<unknown>;
  /** Publishes the tenant's next config snapshot (WP-012). */
  publish(tenantId: string): Promise<unknown>;
}

/** The real publisher: config compiler and snapshot publish. */
export function configPublisher(deps: {
  db: Database;
  snapshots: ConfigSnapshots;
  clock: Clock;
}): ConfigPublisher {
  return {
    // The nested transaction of compileTenantConfig is a savepoint of `tx`, so it sees the
    // change's writes; TenantTx has the `transaction` method TransactionRunner asks for.
    compile: (tx, tenantId) =>
      compileTenantConfig(tx as unknown as TransactionRunner, tenantId, deps.clock),
    publish: (tenantId) =>
      publishTenantConfig({ db: deps.db, snapshots: deps.snapshots, clock: deps.clock }, tenantId),
  };
}

/** The tenant of the request, FORBIDDEN before one is chosen (Q-070). */
export function tenantOf(tenantId: string | null): string {
  if (tenantId === null) throw forbidden('Choose a tenant first');
  return tenantId;
}

/** Thrown inside a transaction to roll it back and return user errors instead. */
export class Refused extends Error {
  readonly errors: UserErrorShape[];
  constructor(errors: UserErrorShape[]) {
    super('refused');
    this.errors = errors;
  }
}

/** Runs `fn`; a `Refused` thrown inside becomes its user errors, after the rollback. */
export async function refusable<T>(
  fn: () => Promise<T>,
): Promise<{ ok: T } | { errors: UserErrorShape[] }> {
  try {
    return { ok: await fn() };
  } catch (error) {
    if (error instanceof Refused) return { errors: error.errors };
    throw error;
  }
}

/**
 * Compiles the tenant's configuration inside the change's transaction, so a change that would
 * make it invalid rolls back with a user error instead of committing an unpublishable state.
 */
export async function compileOrRefuse(
  publisher: ConfigPublisher,
  tx: TenantTx,
  tenantId: string,
  field: string[],
): Promise<void> {
  try {
    await publisher.compile(tx, tenantId);
  } catch (error) {
    if (
      isSpurError(error) &&
      (error.code === 'CONFIG_INVALID' || error.code === 'GRAMMAR_INVALID')
    ) {
      throw new Refused([
        {
          field,
          code: error.code,
          message: `The configuration would not compile: ${error.message}`,
        },
      ]);
    }
    throw error;
  }
}

/** True for a Postgres unique violation (SQLSTATE 23505), also when Drizzle wraps it. */
export function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if ((e as { code?: unknown }).code === '23505') return true;
  }
  return false;
}

/** The whole object at `key`, or null when it is larger than `limit` bytes. */
export async function readBlob(
  blobs: Pick<BlobStore, 'get'>,
  key: string,
  limit: number,
): Promise<Uint8Array | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of await blobs.get(key)) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.byteLength;
    if (size > limit) return null;
    chunks.push(bytes);
  }
  return new Uint8Array(Buffer.concat(chunks));
}
