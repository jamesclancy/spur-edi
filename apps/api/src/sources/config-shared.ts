import { compileTenantConfig, publishTenantConfig } from '@spur/config-compiler';
import {
  type Database,
  lockConfig,
  type TenantTx,
  type TransactionRunner,
  withTenant,
} from '@spur/db';
import { isSpurError } from '@spur/domain';
import { findAmbiguousRules, type TieExample, type TranslationRuleSource } from '@spur/engine';
import { type BaseLogger, forbidden, type SourceResult, type UserErrorShape } from '@spur/graphql';
import type { BlobStore, Clock, ConfigSnapshots } from '@spur/ports';

// Helpers the grammar, mapping and code list sources share (WP-503).

/** What a configuration change does to the snapshot besides writing rows (REQ-ARC-006). */
export interface ConfigPublisher {
  /**
   * Compiles the tenant's configuration as `tx` sees it; throws CONFIG_INVALID. The real one
   * returns the compiled configuration, whose rules the ambiguity check reads.
   */
  compile(tx: TenantTx, tenantId: string): Promise<unknown>;
  /** Publishes the tenant's next config snapshot (WP-012). */
  publish(tenantId: string): Promise<unknown>;
}

/** The part of a compiled configuration that decides which translation rule fires. */
export type CompiledRules = TranslationRuleSource;

/** The rules and groups of a compile result; undefined when it has none (a test double). */
export function compiledRules(compiled: unknown): CompiledRules | undefined {
  const c = compiled as Partial<CompiledRules> | null | undefined;
  return Array.isArray(c?.translationRules) && Array.isArray(c?.partnerGroups)
    ? (c as CompiledRules)
    : undefined;
}

/** The real publisher: config compiler and snapshot publish. */
export function configPublisher(deps: {
  db: Database;
  snapshots: ConfigSnapshots;
  clock: Clock;
  logger?: BaseLogger;
}): ConfigPublisher {
  return {
    // The nested transaction of compileTenantConfig is a savepoint of `tx`, so it sees the
    // change's writes; TenantTx has the `transaction` method TransactionRunner asks for.
    compile: (tx, tenantId) =>
      compileTenantConfig(tx as unknown as TransactionRunner, tenantId, deps.clock),
    async publish(tenantId) {
      try {
        return await publishTenantConfig(
          { db: deps.db, snapshots: deps.snapshots, clock: deps.clock },
          tenantId,
        );
      } catch (error) {
        // The change has committed; the client gets the error's API code (Q-075).
        deps.logger?.error('config snapshot publish failed', {
          tenantId,
          errorCode: isSpurError(error) ? error.code : 'INTERNAL',
        });
        throw error;
      }
    },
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
  publisher: Pick<ConfigPublisher, 'compile'>,
  tx: TenantTx,
  tenantId: string,
  field: string[],
): Promise<CompiledRules | undefined> {
  try {
    return compiledRules(await publisher.compile(tx, tenantId));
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

const describeExample = (example: TieExample): string => {
  const sides = [
    example.fromPartnerId === undefined ? null : `sender ${example.fromPartnerId}`,
    example.toPartnerId === undefined ? null : `receiver ${example.toPartnerId}`,
  ].filter((s) => s !== null);
  return sides.length === 0 ? 'any sender and receiver' : sides.join(' and ');
};

/**
 * One AMBIGUOUS_TRANSLATION user error per pair of active rules in `config` that tie on score
 * and priority for some sender and receiver (REQ-PRT-010, Q-262). Each names both rules.
 */
export function tieErrors(config: CompiledRules, field: string[]): UserErrorShape[] {
  return findAmbiguousRules(config.translationRules, config.partnerGroups).map(
    ({ rules: [a, b], example }) => ({
      field,
      code: 'AMBIGUOUS_TRANSLATION',
      message:
        `Translation rules ${a.id} and ${b.id} would tie on score and priority ` +
        `(for ${describeExample(example)})`,
    }),
  );
}

/** What a source needs to change configuration. */
export interface ConfigArea {
  db: Database;
  clock: Clock;
  publisher: ConfigPublisher;
}

/**
 * One configuration change (REQ-ARC-006, REQ-API-008): `fn` checks and writes the rows and the
 * audit event in a tenant transaction that holds the configuration lock, the result must
 * compile, and one snapshot is published after the commit. `beforeCommit` is the last step of
 * the transaction. A `Refused` leaves nothing behind and publishes nothing.
 */
export async function changeConfig<T>(
  area: ConfigArea,
  tenantId: string | null,
  fn: (tx: TenantTx, tenant: string) => Promise<T>,
  options: {
    field?: string[];
    /**
     * Set on a change that can make two active rules tie (Q-262): the compiled result is
     * checked under the lock, and a tie refuses the change with errors on this field.
     */
    tieField?: string[];
    beforeCommit?: () => Promise<unknown>;
  } = {},
): Promise<SourceResult<T>> {
  const tenant = tenantOf(tenantId);
  const result = await refusable(() =>
    withTenant(area.db, tenant, async (tx) => {
      await lockConfig(tx, tenant);
      const value = await fn(tx, tenant);
      const compiled = await compileOrRefuse(
        area.publisher,
        tx,
        tenant,
        options.field ?? ['input'],
      );
      if (options.tieField !== undefined && compiled !== undefined) {
        refuseIf(tieErrors(compiled, options.tieField));
      }
      await options.beforeCommit?.();
      return value;
    }),
  );
  if ('ok' in result) await area.publisher.publish(tenant);
  return result;
}

/** The user error of an id that names nothing in the tenant. */
export const noSuch = (field: string[], what: string): UserErrorShape => ({
  field,
  code: 'NOT_FOUND',
  message: `No such ${what}`,
});

export const conflict = (field: string[], message: string): UserErrorShape => ({
  field,
  code: 'CONFLICT',
  message,
});

/** Rolls the change back when there are errors. */
export function refuseIf(errors: UserErrorShape[]): void {
  if (errors.length > 0) throw new Refused(errors);
}

/** `rows` in the order of `ids`, null where one is missing (the loaders' contract). */
export function inOrder<R extends { id: string }, T>(
  ids: readonly string[],
  rows: readonly R[],
  toRec: (row: R) => T,
): (T | null)[] {
  const byId = new Map(rows.map((r) => [r.id, toRec(r)]));
  return ids.map((id) => byId.get(id) ?? null);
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
