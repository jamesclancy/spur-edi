import { z } from 'zod';

// SPEC-Q-139: section 8 does not name the `ArtifactError.details` keys of MAPPING_* errors, nor
// how a bulk action's `UserError.field` names the failing id. Read `details.mappingId` and
// `details.line`, and take a field entry that is one of the ids, or `ids.<index>`.
const mappingDetails = z.object({
  mappingId: z.string().min(1),
  line: z.number().int().positive().optional(),
});

/** "Open mapping" for a MAPPING_* error: `/config/mappings/[id]?line=<n>` where details allow. */
export function mappingHref(
  tenant: string,
  error: { code: string; details?: unknown } | null | undefined,
): string | undefined {
  if (!error?.code.startsWith('MAPPING_')) return undefined;
  const details = mappingDetails.safeParse(error.details);
  if (!details.success) return undefined;
  const base = `/t/${tenant}/config/mappings/${encodeURIComponent(details.data.mappingId)}`;
  return details.data.line === undefined ? base : `${base}?line=${details.data.line}`;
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
