import { SpurError } from '@spur/domain';

/** Prefix shared by every monthly artifact index; the template and queries use `artifacts-*`. */
export const INDEX_PREFIX = 'artifacts-';
export const INDEX_PATTERN = `${INDEX_PREFIX}*`;

/** The monthly index for an artifact: `artifacts-YYYY.MM` from `createdAt` in UTC (section 7). */
export function indexName(createdAt: string): string {
  const ms = Date.parse(createdAt);
  if (Number.isNaN(ms)) {
    throw new SpurError('FIELD_INVALID', 'createdAt is not an ISO 8601 instant', {
      details: { field: 'createdAt' },
    });
  }
  const d = new Date(ms);
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${INDEX_PREFIX}${d.getUTCFullYear()}.${month}`;
}
