// The bundle download link (WP-512, REQ-API-005): the console presigns a bundle's URL only when an
// admin follows the link, so a URL is never older than its 5-minute validity.
// SPEC-Q-299: section 13 has no one-bundle query, so this reads (and the API audits) the URL of
// every bundle of the tenant on each click.
import { z } from 'zod';
import { GraphQLRequestError } from './graphql';

const idSchema = z.uuid();
const urlSchema = z.url({ protocol: /^https?$/ });

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/**
 * Redirects to the bundle's presigned URL. `load` reads the tenant's bundles with their URLs;
 * an unknown id is 404, a refused or failed read 403 or 502. Other errors (such as Next's sign-in
 * redirect) propagate.
 */
export async function bundleDownload(
  id: string,
  load: () => Promise<{ configBundles: { id: string; downloadUrl: string }[] }>,
): Promise<Response> {
  if (!idSchema.safeParse(id).success) return text(404, 'Bundle not found');
  let bundles: { id: string; downloadUrl: string }[];
  try {
    bundles = (await load()).configBundles;
  } catch (error) {
    if (!(error instanceof GraphQLRequestError)) throw error;
    const refused = error.errors.some((e) =>
      ['FORBIDDEN', 'UNAUTHENTICATED'].includes(e.extensions?.code ?? ''),
    );
    return refused
      ? text(403, 'Not authorized to download bundles')
      : text(502, 'The bundle could not be read; try again');
  }
  const url = urlSchema.safeParse(bundles.find((b) => b.id === id)?.downloadUrl);
  if (!url.success) return text(404, 'Bundle not found');
  return new Response(null, {
    status: 303,
    headers: { location: url.data, 'cache-control': 'no-store' },
  });
}
