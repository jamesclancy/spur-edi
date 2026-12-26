import { createHash } from 'node:crypto';
import { MemorySearchIndex } from '@spur/adapters-local';
import type { ArtifactIndexDoc } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { type SeedPlan, seedDocs, seedIndex, seedTenantIds } from '../src/seed-index/index.ts';

const END = new Date('2026-12-26T00:00:00.000Z');
const plan = (over: Partial<SeedPlan> = {}): SeedPlan => ({
  seed: '7',
  tenantIds: seedTenantIds('7', 3),
  days: 90,
  docs: 3_000,
  end: END,
  ...over,
});
const digest = (docs: Iterable<ArtifactIndexDoc>) => {
  const hash = createHash('sha256');
  for (const doc of docs) hash.update(JSON.stringify(doc));
  return hash.digest('hex');
};

describe('index seeder (deliverable 2, NFR-04 harness)', () => {
  it('NFR-04 AC2 the same seed writes the same documents; another seed others', () => {
    expect(digest(seedDocs(plan()))).toBe(digest(seedDocs(plan())));
    expect(digest(seedDocs(plan({ seed: '8' })))).not.toBe(digest(seedDocs(plan())));
    expect(seedTenantIds('7', 2)).toEqual(seedTenantIds('7', 2));
    expect(new Set(seedTenantIds('7', 50)).size).toBe(50);
  });

  it('NFR-04 AC2 documents spread over the days, tenants and fields with unique ids', () => {
    const docs = [...seedDocs(plan())];
    expect(docs).toHaveLength(3_000);
    expect(new Set(docs.map((d) => d.id)).size).toBe(3_000);
    const from = END.getTime() - 90 * 86_400_000;
    for (const d of docs) {
      const t = Date.parse(d.createdAt);
      expect(t).toBeGreaterThanOrEqual(from);
      expect(t).toBeLessThan(END.getTime());
      expect(Date.parse(d.updatedAt)).toBeGreaterThanOrEqual(t);
    }
    const count = (f: (d: ArtifactIndexDoc) => string) =>
      docs.reduce((m, d) => m.set(f(d), (m.get(f(d)) ?? 0) + 1), new Map<string, number>());
    const tenants = count((d) => d.tenantId);
    expect([...tenants.keys()].sort()).toEqual([...plan().tenantIds].sort());
    // Skewed: the first tenant is the biggest.
    expect(tenants.get(plan().tenantIds[0] as string)).toBeGreaterThan(1_200);
    expect(count((d) => d.kind)).toEqual(
      new Map([
        ['document', expect.any(Number)],
        ['file', expect.any(Number)],
      ]),
    );
    const statuses = count((d) => d.status);
    expect((statuses.get('ok') ?? 0) / 3_000).toBeGreaterThan(0.9);
    expect(statuses.get('error')).toBeGreaterThan(0);
    expect(docs.filter((d) => d.status === 'error').every((d) => d.error?.code)).toBe(true);
    expect(count((d) => d.messageType ?? '').size).toBeGreaterThan(3);
    expect(new Set(docs.map((d) => d.createdAt.slice(0, 10))).size).toBe(90);
    expect(docs.filter((d) => d.kind === 'document').every((d) => d.businessRef)).toBe(true);
  });

  it('NFR-04 AC2 seeding writes every document through the SearchIndex port in bulk batches', async () => {
    const index = new MemorySearchIndex();
    const sizes: number[] = [];
    const upsert = index.upsert.bind(index);
    index.upsert = async (docs) => {
      sizes.push(docs.length);
      await upsert(docs);
    };
    const progress: number[] = [];
    const result = await seedIndex(index, plan({ docs: 2_500 }), {
      batch: 1_000,
      concurrency: 2,
      onProgress: (n) => progress.push(n),
    });
    expect(result).toEqual({ docs: 2_500, batches: 3 });
    expect(sizes.sort()).toEqual([1_000, 1_000, 500]);
    expect(progress.at(-1)).toBe(2_500);
    let total = 0;
    for (const tenantId of plan().tenantIds) {
      const page = await index.query(
        tenantId,
        { from: '2026-01-01T00:00:00.000Z', to: END.toISOString(), includeChunks: true },
        { first: 1 },
      );
      total += page.totalCount ?? 0;
    }
    expect(total).toBe(2_500);
  });
});
