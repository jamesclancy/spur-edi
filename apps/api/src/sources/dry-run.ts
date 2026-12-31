import { createMemoryTrackingStore, MemoryBlobStore } from '@spur/adapters-local';
import type { ChannelRegistry } from '@spur/channels';
import { ERROR_CATALOGUE, isErrorCode, isSpurError } from '@spur/domain';
import { type DryRunResult, dryRunRoute } from '@spur/engine';
import type { DryRunResultShape, RoutesSource } from '@spur/graphql';
import type { BlobStore, Clock, ConfigSnapshots, ScriptRuntime } from '@spur/ports';
import { placeholderSecrets } from '../placeholder-secrets.ts';
import { readBlob, tenantOf } from './config-shared.ts';
import { SAMPLE_MAX_BYTES } from './grammars.ts';

export interface DryRunDeps {
  /** Read only: the tenant's current snapshot. */
  snapshots: Pick<ConfigSnapshots, 'current'>;
  /** Read only: the staged sample. */
  blobs: Pick<BlobStore, 'get'>;
  /** The mapping sandbox; it keeps no state between runs (Q-291). */
  runtime: ScriptRuntime;
  channelRegistry: ChannelRegistry;
  clock: Clock;
}

const userError = (field: string, code: string, message: string) => ({
  errors: [{ field: [field], code, message }],
});

/**
 * `RoutesSource.dryRun` for one request's tenant (WP-504c). The sample and the snapshot are read in
 * the principal's tenant only (REQ-SEC-001); the engine writes to memory stores made for this call
 * and dropped after it, so no tracking item, payload object or job is written (WP-504 AC10).
 */
export function routeDryRun(deps: DryRunDeps, tenantId: string | null): RoutesSource['dryRun'] {
  return async (routeId, uploadKey) => {
    const tenant = tenantOf(tenantId);
    let bytes: Uint8Array | null;
    try {
      bytes = await readBlob(deps.blobs, uploadKey, SAMPLE_MAX_BYTES);
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'NOT_FOUND') throw error;
      return userError('uploadKey', 'NOT_FOUND', 'Nothing was uploaded to this key');
    }
    if (bytes === null) {
      return userError(
        'uploadKey',
        'FIELD_INVALID',
        `The sample is larger than ${SAMPLE_MAX_BYTES} bytes`,
      );
    }
    const { clock } = deps;
    try {
      const result = await dryRunRoute(
        {
          snapshots: deps.snapshots,
          scratch: {
            clock,
            // REQ-CH-004 (WP-838b, P8-F01): the preview goes to the caller, so no stored secret.
            secrets: placeholderSecrets,
            scripts: deps.runtime,
            blobs: new MemoryBlobStore({ clock }),
            tracking: createMemoryTrackingStore({ clock }),
          },
          channels: deps.channelRegistry,
        },
        { tenantId: tenant, routeId, bytes },
      );
      return { ok: resultShape(result) };
    } catch (error) {
      // A route the tenant does not have, or a tenant without a snapshot yet.
      if (isSpurError(error) && error.code === 'NOT_FOUND') {
        return userError('routeId', 'NOT_FOUND', 'No active route has this id');
      }
      throw error;
    }
  };
}

/** The engine's result as `DryRunResult`; catalogue severity, retryability and help are added. */
export function resultShape(result: DryRunResult): DryRunResultShape {
  const { error } = result;
  const entry = error && isErrorCode(error.code) ? ERROR_CATALOGUE[error.code] : undefined;
  return {
    ok: result.ok,
    documents: result.documents,
    outputs: result.outputs,
    issues: result.issues.map((i) => ({
      code: i.code,
      severity: i.severity,
      message: i.message,
      recordId: i.recordId,
      path: i.path,
      fieldAddr: i.field,
      line: i.segment,
      byteOffset: i.byteOffset,
    })),
    error:
      error === null
        ? null
        : {
            code: error.code,
            message: error.message,
            severity: entry?.severity ?? 'error',
            retryable: entry?.retryable ?? false,
            help: entry?.help ?? null,
            tenantCode: error.tenantCode ?? null,
            details: error.details ?? null,
          },
  };
}
