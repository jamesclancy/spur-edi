import { z } from 'zod';
import { configItemHref, mappingVersionHref } from './config-paths';

// Section 8 (Q-139, decided): MAPPING_* errors carry `details { mappingId, versionId, line,
// column }`. The artifact's `mappingVersion { version mapping { id } }` names the version
// (CR-020); without one the link falls back to `details.mappingId`. Bulk actions name a failing
// id by `UserError.field = ["ids", "<index>"]` (REQ-API-004, Q-139); an id or `ids.<index>` in
// the field is accepted too.
/** A source line number, as error details and studio links carry it. */
export const lineNumberSchema = z.number().int().positive();

const mappingDetails = z.object({
  mappingId: z.string().min(1).optional(),
  line: lineNumberSchema.optional(),
});

export interface MappingErrorArtifact {
  error?: { code: string; details?: unknown } | null;
  mappingVersion?: { version: number; mapping: { id: string } } | null;
}

/**
 * "Open mapping" for a MAPPING_* error: `/config/mappings/[mappingId]?version=<n>&line=<n>`,
 * leaving out `version` without a mapping version and `line` when details have none.
 */
export function mappingHref(tenant: string, artifact: MappingErrorArtifact): string | undefined {
  const { error, mappingVersion } = artifact;
  if (!error?.code.startsWith('MAPPING_')) return undefined;
  const parsed = mappingDetails.safeParse(error.details);
  const details = parsed.success ? parsed.data : {};
  const base = mappingVersion
    ? mappingVersionHref(tenant, mappingVersion.mapping.id, mappingVersion.version)
    : details.mappingId === undefined
      ? undefined
      : configItemHref(tenant, 'mapping', details.mappingId);
  if (base === undefined || details.line === undefined) return base;
  return `${base}${base.includes('?') ? '&' : '?'}line=${details.line}`;
}

export interface UserErrorLike {
  field?: readonly string[] | null;
  message: string;
}

/** Per-id messages from a bulk action's `UserError`s; errors naming no id are under `''`. */
export function errorsById(
  ids: readonly string[],
  errors: readonly UserErrorLike[],
): Map<string, string> {
  const byId = new Map<string, string>();
  const add = (key: string, message: string) => {
    const before = byId.get(key);
    byId.set(key, before ? `${before}; ${message}` : message);
  };
  for (const error of errors) {
    const field = error.field ?? [];
    const direct = field.find((f) => ids.includes(f));
    const indexed = field.map((f) => /^(?:ids\.)?(\d+)$/.exec(f)?.[1]).find(Boolean);
    const id = direct ?? (indexed === undefined ? undefined : ids[Number(indexed)]);
    add(id ?? '', error.message);
  }
  return byId;
}
