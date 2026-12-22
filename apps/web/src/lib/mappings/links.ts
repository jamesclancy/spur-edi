// Links into the mapping studio (WP-528, CR-020, WP-507 Errors screen):
// `/config/mappings/[id]?line=<n>` and `?version=<n>&line=<n>`.
import { z } from 'zod';
import { lineNumberSchema } from '../error-links';

export interface StudioLink {
  line?: number;
  version?: number;
}

/** A search param holding a positive integer (at most 9 digits), validated as error links do. */
const paramSchema = z
  .string()
  .regex(/^[0-9]{1,9}$/)
  .transform(Number)
  .pipe(lineNumberSchema);

const positive = (v: string | string[] | undefined): number | undefined => {
  const parsed = paramSchema.safeParse(Array.isArray(v) ? v[0] : v);
  return parsed.success ? parsed.data : undefined;
};

/** `line` and `version` from the URL's search params; anything but a positive integer is ignored. */
export function readStudioLink(params: Record<string, string | string[] | undefined>): StudioLink {
  const line = positive(params.line);
  const version = positive(params.version);
  return { ...(line ? { line } : {}), ...(version ? { version } : {}) };
}

export interface OpenedVersion {
  /** The version to show read-only; null for the draft (or the published source with no draft). */
  version: number | null;
  /** Set when the link named a version the mapping does not have. */
  notice: string | null;
}

/**
 * Which version a link opens: a published (or any non-draft) version opens read-only (REQ-SCR-010);
 * the draft's own number opens the editable draft; an unknown number falls back to the draft
 * with a notice (CR-020).
 */
export function openVersion(
  link: StudioLink,
  versions: readonly { version: number }[],
  draftVersion: number | null,
): OpenedVersion {
  if (link.version === undefined || link.version === draftVersion) {
    return { version: null, notice: null };
  }
  if (versions.some((v) => v.version === link.version)) {
    return { version: link.version, notice: null };
  }
  return {
    version: null,
    notice: `Version ${link.version} does not exist; showing the ${draftVersion === null ? 'current source' : 'draft'}.`,
  };
}
