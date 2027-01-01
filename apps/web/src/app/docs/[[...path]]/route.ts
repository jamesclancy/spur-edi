import site from '../../../generated/docs-site.json' with { type: 'json' };
import { docsResponse } from '../../../server/docs-site';

const FILES: Readonly<Record<string, string>> = site.files;

/** The built user guide, signed out (WP-910, Q-1123); proxy.ts sets the security headers. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const { path = [] } = await params;
  return docsResponse(path, FILES);
}
