// Deep freezing of shared read-only data (WP-323, WP-325). A config snapshot is shared by every
// caller of `ConfigSnapshots.current`, in the blob adapter and in the in-memory fake alike, so a
// write into it must throw instead of changing what other callers see.

/**
 * Freezes `value` and every object and array reached from it, in place, and returns it. A
 * snapshot is plain JSON data (no cycles), so a recursive walk is enough. Already frozen
 * subtrees are skipped.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
