const PROBE_ORIGIN = 'https://return-to.invalid';

/**
 * A same-origin relative path to return to after sign-in; anything else becomes `/` (WP-805 AC3).
 * Refused: absolute and scheme-relative URLs (`//host`), backslashes, encoded slashes, and
 * whitespace or control characters, which the URL parser strips (`/\t/host` is `//host`). What
 * passes must also resolve on the console's own origin.
 */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//')) return '/';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  if (/[\\\s\u0000-\u001f\u007f]|%(?:2f|5c)/i.test(value)) return '/';
  const url = new URL(value, PROBE_ORIGIN);
  if (url.origin !== PROBE_ORIGIN) return '/';
  return value;
}
