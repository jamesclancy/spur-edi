// WP-810b (Q-1067c, REQ-SEC-016): CloudFormation owns the console app client and writes the
// template's provider list back on every update of it, which drops each tenant provider. The
// reconcile makes the client match the rows again: after each auth-stack deploy and on a schedule
// as a backstop (SPEC-Q-1083). It goes through the frozen `setEnabled` port only, under the same
// provider-list lock as the tenant's own changes, so it never races an admin's toggle.
import type { Logger } from '@spur/adapters-local';
import { type Database, providersForReconcile } from '@spur/db';
import { isSpurError, SpurError } from '@spur/domain';
import type { Clock, IdentityProviderAdmin } from '@spur/ports';
import { lockProviderList } from './sources/identity-providers.ts';

export interface ReconcileDeps {
  db: Pick<Database, 'transaction'>;
  admin: IdentityProviderAdmin;
  logger: Logger;
  clock: Clock;
}

export interface ReconcileResult {
  checked: number;
  failed: number;
}

/**
 * The failure's name for a log line (REQ-CON-008): the AWS error name the adapter kept, else the
 * Spur error code, else the error's class name. Never its message, which may quote a request.
 */
export function errorNameOf(error: unknown): string {
  if (isSpurError(error)) {
    const name = error.details?.errorName;
    return typeof name === 'string' ? name : error.code;
  }
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * Puts every enabled tenant provider back on the console client and takes every disabled one off
 * (SPEC-Q-1084), in name order, in one transaction that holds the provider-list lock. One row's
 * failure does not stop the others; when any failed, it throws INTERNAL after the loop so the
 * Lambda reports an error and the `identity-provider-reconcile` alarm fires.
 */
export async function reconcileTenantProviders(deps: ReconcileDeps): Promise<ReconcileResult> {
  const { db, admin, logger, clock } = deps;
  const started = clock.now().getTime();
  const result = await db.transaction(async (tx) => {
    await lockProviderList(tx);
    const rows = await providersForReconcile(tx);
    let failed = 0;
    for (const row of rows) {
      try {
        await admin.setEnabled(row.name, row.enabled);
      } catch (error) {
        failed += 1;
        logger.error('identity_provider.reconcile_failed', {
          provider: row.name,
          operation: row.enabled ? 'enable' : 'disable',
          errorName: errorNameOf(error),
        });
      }
    }
    return { checked: rows.length, failed };
  });
  logger.info('identity_provider.reconcile', {
    ...result,
    durationMs: clock.now().getTime() - started,
  });
  if (result.failed > 0) {
    throw new SpurError(
      'INTERNAL',
      `Identity provider reconcile failed for ${result.failed} of ${result.checked} providers`,
      { details: { ...result } },
    );
  }
  return result;
}
