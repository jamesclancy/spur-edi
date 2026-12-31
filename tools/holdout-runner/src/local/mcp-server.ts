import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// The stdio MCP server an `mcp` step starts (CR-093 section 5, WP-837b): `spur-mcp` of `apps/mcp`,
// run by the Node that runs the runner, as the server's README tells an MCP client to start it.

const mcpDir = (): string =>
  dirname(createRequire(import.meta.url).resolve('@spur/mcp/package.json'));

/** `node <apps/mcp>/src/bin.ts`. */
export function spurMcpServer(): { command: string; args: readonly string[] } {
  return { command: process.execPath, args: [join(mcpDir(), 'src', 'bin.ts')] };
}

/** The MCP server's persisted-document manifest, which the API loads (WP-816). */
export function spurMcpManifest(): string {
  return join(mcpDir(), 'persisted-documents.json');
}
