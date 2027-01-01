import site from '../../../generated/landing-site.json' with { type: 'json' };
import { decodeLandingFiles, landingResponse } from '../../../server/landing-site';

const FILES = decodeLandingFiles(site.files);

/**
 * The public landing page, signed out (WP-1004, Q-1160), beside the guide under /docs; proxy.ts
 * sets the security headers. // SPEC-Q-1160
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const { path = [] } = await params;
  return landingResponse(path, FILES, request.headers.get('range'));
}
