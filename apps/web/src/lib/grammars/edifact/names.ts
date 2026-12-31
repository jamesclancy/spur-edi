// Archive entry names (WP-917 deliverable 2). Zips made on Windows may use `\` between folders,
// and member names differ only in case between tools (`segs.99z`, `SEGS.99Z`). A name is
// matched by its last segment in upper case, as the shared parser does, but here both separators
// count, so `DIR\SEGS.99Z` is found as `SEGS.99Z` (WP-915 review).

export type EntryName =
  /** `path` uses `/` between folders; `key` is the last segment in upper case. */
  | { kind: 'member'; path: string; key: string }
  | { kind: 'folder' }
  /** NUL, an absolute path (`/x`, `\x`, `C:x`) or a `..` segment: ignored (REQ-CON-003). */
  // Deliverables 2 and 5: ignored and reported, not a refusal of the whole archive.
  | { kind: 'unsafe' };

export function normaliseEntryName(raw: string): EntryName {
  const path = raw.replace(/\\/g, '/');
  const segments = path.split('/').filter((s) => s !== '' && s !== '.');
  if (
    raw.includes('\0') ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path) ||
    segments.includes('..')
  ) {
    return { kind: 'unsafe' };
  }
  if (path.endsWith('/') || segments.length === 0) return { kind: 'folder' };
  const last = segments[segments.length - 1] as string;
  return { kind: 'member', path: segments.join('/'), key: last.toUpperCase() };
}
