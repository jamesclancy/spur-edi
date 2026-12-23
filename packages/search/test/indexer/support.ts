import { SpurError } from '@spur/domain';
import type { Artifact, ArtifactIndexDoc } from '@spur/ports';
import { DEFAULT_RETENTION, encodeArtifact, type Item, keys } from '@spur/tracking';
import { buildBulkUpsert } from '../../src/bulk.ts';
import type { IndexerDeps, TrackingChangeRecord } from '../../src/indexer.ts';
import { fullArtifact } from '../fixtures.ts';

export const TENANT_A = '0190a000-0000-7000-8000-00000000000a';
export const TENANT_B = '0190a000-0000-7000-8000-00000000000b';
export const NOW = '2026-11-15T10:01:10.000Z';

export function artifactId(n: number): string {
  return `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

/** The change record of a committed artifact write. */
export function change(overrides: Partial<Artifact> = {}): TrackingChangeRecord {
  const artifact = fullArtifact(overrides);
  return {
    eventName: 'MODIFY',
    keys: keys.artifact(artifact.tenantId, artifact.id),
    newImage: encodeArtifact(artifact, DEFAULT_RETENTION) as Item,
  };
}

/** Records bulk calls and applies external versioning, as the real adapters do. */
export class FakeIndex {
  readonly calls: ArtifactIndexDoc[][] = [];
  readonly docs = new Map<string, ArtifactIndexDoc>();
  /** Errors for the next calls, in order; `undefined` lets a call through. */
  readonly errors: (unknown | undefined)[] = [];

  async upsert(docs: ArtifactIndexDoc[]): Promise<void> {
    this.calls.push(docs);
    const error = this.errors.shift();
    if (error !== undefined) throw error;
    buildBulkUpsert(docs);
    for (const doc of docs) {
      const current = this.docs.get(doc.id);
      if (current === undefined || doc.version > current.version) this.docs.set(doc.id, doc);
    }
  }
}

export function rejection(...failedIds: string[]): SpurError {
  return new SpurError('INTERNAL', 'rejected', { details: { operation: 'bulk', failedIds } });
}

export function harness() {
  const search = new FakeIndex();
  const metrics: { name: string; value: number }[] = [];
  const logs: { level: string; message: string; data?: Record<string, unknown> }[] = [];
  const log = (level: string) => (message: string, data?: Record<string, unknown>) => {
    logs.push({ level, message, ...(data === undefined ? {} : { data }) });
  };
  const deps: IndexerDeps = {
    search,
    clock: { now: () => new Date(NOW) },
    metrics: { emit: (name, value) => metrics.push({ name, value }) },
    logger: { warn: log('warn'), error: log('error') },
  };
  return { search, metrics, logs, deps };
}
