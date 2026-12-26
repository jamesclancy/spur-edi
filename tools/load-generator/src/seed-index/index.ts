import type { ArtifactIndexDoc, SearchIndex } from '@spur/ports';
import { type SeedPlan, seedDocs } from './generate.ts';

export * from './generate.ts';

export interface SeedOptions {
  /** Documents per bulk write. */
  batch: number;
  /** Bulk writes in flight at once. */
  concurrency: number;
  /** Documents written so far, after each batch. */
  onProgress?: (written: number) => void;
}

/** Writes a plan's documents through the `SearchIndex` port in bulk batches (deliverable 2). */
export async function seedIndex(
  search: SearchIndex,
  plan: SeedPlan,
  options: SeedOptions,
): Promise<{ docs: number; batches: number }> {
  const inFlight = new Set<Promise<void>>();
  let written = 0;
  let batches = 0;
  let batch: ArtifactIndexDoc[] = [];
  const flush = async (docs: ArtifactIndexDoc[]) => {
    while (inFlight.size >= options.concurrency) await Promise.race(inFlight);
    batches += 1;
    const write: Promise<void> = search.upsert(docs).then(() => {
      inFlight.delete(write);
      written += docs.length;
      options.onProgress?.(written);
    });
    inFlight.add(write);
  };
  for (const doc of seedDocs(plan)) {
    batch.push(doc);
    if (batch.length === options.batch) {
      await flush(batch);
      batch = [];
    }
  }
  if (batch.length > 0) await flush(batch);
  await Promise.all(inFlight);
  return { docs: written, batches };
}
