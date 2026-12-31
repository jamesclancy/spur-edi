import { MCP_METADATA_PATH, MCP_RESOURCE_PATH } from './stacks/mcp-stack.ts';

/** The fetch the smoke test uses: the global one, or a fake in tests. */
export type SmokeFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** One JSON-RPC initialize, sent without a token. */
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'spur-deploy-smoke', version: '1' },
  },
});

/**
 * WP-820 deliverable 4: the deploy's smoke test of a hosted MCP server, with no credential. The
 * protected resource metadata (RFC 9728) answers 200 and names the resource, and an initialize
 * without a token is refused 401 with `WWW-Authenticate` naming that metadata, so the domain, the
 * route, the web ACL and the function are all in the path. Returns the problems found; none means
 * it passed. Messages hold statuses and URLs only, never a body.
 */
export async function smokeTestMcp(domainName: string, fetchFn: SmokeFetch): Promise<string[]> {
  const origin = `https://${domainName}`;
  const resource = `${origin}${MCP_RESOURCE_PATH}`;
  const metadataUrl = `${origin}${MCP_METADATA_PATH}${MCP_RESOURCE_PATH}`;
  const problems: string[] = [];
  try {
    const metadata = await fetchFn(metadataUrl, { headers: { accept: 'application/json' } });
    const body = metadata.ok ? ((await metadata.json()) as { resource?: unknown }) : {};
    if (metadata.status !== 200) {
      problems.push(`${metadataUrl} answered ${metadata.status}, not 200`);
    } else if (body.resource !== resource) {
      problems.push(`${metadataUrl} does not name the resource ${resource}`);
    }
    const refused = await fetchFn(resource, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: INITIALIZE,
    });
    const challenge = refused.headers.get('www-authenticate') ?? '';
    if (refused.status !== 401) {
      problems.push(`${resource} without a token answered ${refused.status}, not 401`);
    } else if (!challenge.includes(`resource_metadata="${metadataUrl}"`)) {
      problems.push(`${resource} 401 does not name the resource metadata`);
    }
  } catch (error) {
    problems.push(`${origin} could not be reached: ${(error as Error).name}`);
  }
  return problems;
}
