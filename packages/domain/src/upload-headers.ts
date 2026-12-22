/**
 * The shape of the BlobStore port's `PresignPutMeta` (CR-025) this package needs; domain does
 * not depend on ports.
 */
export interface PresignPutMetaLike {
  filename?: string;
  contentType?: string;
}

/** The object-metadata header that carries an upload's original file name (Q-073, CR-025). */
export const UPLOAD_FILENAME_HEADER = 'x-amz-meta-filename';

/** Printable ASCII with no leading or trailing space, and no `%`. */
const SAFE_HEADER_VALUE = /^[\x21-\x24\x26-\x7e](?:[\x20-\x24\x26-\x7e]*[\x21-\x24\x26-\x7e])?$/;

/** RFC 3986 percent-encoding of the UTF-8 bytes: every character but the unreserved set. */
function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The request headers a presigned PUT is signed with and the client must send (CR-025). The API
 * returns them in `PresignedUpload.headers` and every BlobStore adapter signs exactly these, so
 * the two always match. Header names are lower case. An empty or missing value adds no header.
 *
 * The file name is percent-encoded (UTF-8, RFC 3986) when it holds anything outside printable
 * ASCII. SPEC-Q-200: it is also encoded when it holds `%` or a leading or trailing space, so a
 * reader can always percent-decode the stored value and HTTP never trims it.
 */
export function presignPutHeaders(meta: PresignPutMetaLike = {}): Record<string, string> {
  const headers: Record<string, string> = {};
  if (meta.contentType) headers['content-type'] = meta.contentType;
  if (meta.filename) {
    headers[UPLOAD_FILENAME_HEADER] = SAFE_HEADER_VALUE.test(meta.filename)
      ? meta.filename
      : percentEncode(meta.filename);
  }
  return headers;
}
