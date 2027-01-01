/**
 * The user guide under /docs (WP-910, Q-1123): the built site's files, by path, as codegen copied
 * them (scripts/emit-docs-site.ts). Served signed out; proxy.ts adds the console's security
 * headers. Only files of the built site are served, so no path reaches anything else.
 */
const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
};

const notFound = () =>
  new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });

/**
 * The response for `/docs/<segments>`. A folder, `/docs` itself included, redirects to its
 * `index.html`, so the pages' relative links resolve under /docs.
 */
export function docsResponse(
  segments: readonly string[],
  files: Readonly<Record<string, string>>,
): Response {
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return notFound();
  const path = segments.join('/');
  if (!Object.hasOwn(files, path)) {
    const index = path === '' ? 'index.html' : `${path}/index.html`;
    if (!Object.hasOwn(files, index)) return notFound();
    // Relative, so it holds behind CloudFront and on any host name.
    return new Response(null, { status: 308, headers: { location: `/docs/${index}` } });
  }
  const type = TYPES[path.slice(path.lastIndexOf('.') + 1)];
  if (type === undefined) return notFound();
  return new Response(files[path], {
    headers: { 'content-type': type, 'cache-control': 'public, max-age=300' },
  });
}
