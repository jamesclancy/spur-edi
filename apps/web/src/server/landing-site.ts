/**
 * The public landing page under /welcome (WP-1004, Q-1160): the files the landing build writes, by
 * path, as codegen copied them (scripts/emit-landing-site.ts). Served signed out; proxy.ts adds the
 * console's security headers. Only files of the built page are served, so no path reaches anything
 * else. Clips answer byte ranges, which browsers need to seek (Q-1161).
 */
const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  webm: 'video/webm',
};

/** Files served in byte ranges: the clips. */
const RANGED = new Set(['webm']);

const CACHE = 'public, max-age=300';

export type LandingFiles = Readonly<Record<string, Uint8Array<ArrayBuffer>>>;

/** The generated files, base64 by path, as bytes. */
export function decodeLandingFiles(encoded: Readonly<Record<string, string>>): LandingFiles {
  return Object.fromEntries(
    Object.entries(encoded).map(([name, base64]) => [
      name,
      new Uint8Array(Buffer.from(base64, 'base64')),
    ]),
  );
}

const notFound = () =>
  new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });

/**
 * One `Range: bytes=` range of a file of `size` bytes (RFC 9110, section 14). `undefined` means
 * serve the whole file: no header, another unit, several ranges or a malformed one.
 */
export function byteRange(
  header: string | null,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | undefined {
  const match = header === null ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return undefined;
  const [, first = '', last = ''] = match;
  if (first === '' && last === '') return undefined;
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (last !== '' && Number(last) < start) return undefined;
  if (start >= size) return 'unsatisfiable';
  return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

/**
 * The response for `/welcome/<segments>`. `/welcome` itself redirects to its `index.html`, so the
 * page's relative links (its stylesheet, its assets and `../docs/`) resolve.
 */
export function landingResponse(
  segments: readonly string[],
  files: LandingFiles,
  range: string | null,
): Response {
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return notFound();
  const path = segments.join('/');
  if (!Object.hasOwn(files, path)) {
    // Relative, so it holds behind CloudFront and on any host name; only the page's own index.
    if (path === '' && Object.hasOwn(files, 'index.html')) {
      return new Response(null, { status: 308, headers: { location: '/welcome/index.html' } });
    }
    return notFound();
  }
  const extension = path.slice(path.lastIndexOf('.') + 1);
  const type = TYPES[extension];
  const body = files[path];
  if (type === undefined || body === undefined) return notFound();
  if (!RANGED.has(extension)) {
    return new Response(body, { headers: { 'content-type': type, 'cache-control': CACHE } });
  }
  const headers = { 'content-type': type, 'cache-control': CACHE, 'accept-ranges': 'bytes' };
  const wanted = byteRange(range, body.length);
  if (wanted === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { ...headers, 'content-range': `bytes */${body.length}` },
    });
  }
  if (wanted === undefined) {
    return new Response(body, {
      headers: { ...headers, 'content-length': String(body.length) },
    });
  }
  const part = body.subarray(wanted.start, wanted.end + 1);
  return new Response(part, {
    status: 206,
    headers: {
      ...headers,
      'content-length': String(part.length),
      'content-range': `bytes ${wanted.start}-${wanted.end}/${body.length}`,
    },
  });
}
