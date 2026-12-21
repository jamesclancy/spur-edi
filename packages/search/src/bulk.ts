import { SpurError } from '@spur/domain';
import type { Artifact, ArtifactIndexDoc } from '@spur/ports';
import { z } from 'zod';
import { indexName } from './index-name.ts';
import { toIndexDoc } from './to-doc.ts';

/** The fields a bulk write needs to place, route and version a document. */
const writableSchema = z.object({
  tenantId: z.string().min(1),
  id: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
  version: z.number().int().nonnegative(),
});

/**
 * NDJSON-ready bulk body: one `index` action per document into its monthly index, with the
 * tenant id as routing and the item's `version` as external version (section 7). OpenSearch
 * rejects an older version with a 409, so a late write never overwrites newer state.
 */
export function buildBulkUpsert(docs: readonly ArtifactIndexDoc[]): Record<string, unknown>[] {
  const body: Record<string, unknown>[] = [];
  for (const doc of docs) {
    const parsed = writableSchema.safeParse(doc);
    if (!parsed.success) {
      throw new SpurError('FIELD_INVALID', 'Index document is missing a placement field', {
        details: { problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
      });
    }
    body.push({
      index: {
        _index: indexName(parsed.data.createdAt),
        _id: parsed.data.id,
        routing: parsed.data.tenantId,
        version: parsed.data.version,
        version_type: 'external',
      },
    });
    body.push(toIndexDoc(doc as Artifact));
  }
  return body;
}
