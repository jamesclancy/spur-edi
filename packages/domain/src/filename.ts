// REQ-CH-001, REQ-SCR-012, CR-030 "Limits": the remote filename rule. Channel filename templates
// (packages/channels `renderFilename`) and outbound filename hooks (packages/script-runtime) both
// check their names with it, so the two cannot drift apart.

/** Characters no remote file system or protocol here accepts in a name. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects.
const ILLEGAL = /[/\\:*?"<>|\u0000-\u001f\u007f]/;

/** The longest remote filename, in UTF-16 code units. */
export const MAX_REMOTE_FILENAME_LENGTH = 255;

/** True when `text` has a character not allowed anywhere in a remote filename. */
export function hasIllegalFilenameCharacters(text: string): boolean {
  return ILLEGAL.test(text);
}

/**
 * True for a name that is safe as one file in a channel's folder: non-empty, not `.` or `..`, at
 * most `MAX_REMOTE_FILENAME_LENGTH` characters, and none of the characters
 * `hasIllegalFilenameCharacters` refuses.
 */
export function isRemoteFilename(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    name.length <= MAX_REMOTE_FILENAME_LENGTH &&
    !hasIllegalFilenameCharacters(name)
  );
}
