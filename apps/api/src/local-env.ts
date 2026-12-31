import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The MCP server's committed manifest (WP-816), which the local stack loads by default (WP-820
 * deliverable 5): the stdio MCP server sends only persisted document ids (REQ-MCP-004).
 */
export const LOCAL_MCP_MANIFEST = fileURLToPath(
  new URL('../../mcp/persisted-documents.json', import.meta.url),
);

/**
 * The local API's environment (`pnpm dev`, `pnpm dev:api`): `SPUR_MCP_PERSISTED_DOCUMENTS` is the
 * MCP manifest unless the environment names one, so the API recognises the stdio MCP server's
 * requests as MCP requests (CR-094). Nothing is added when the file is missing.
 */
export function localApiEnv(
  env: Record<string, string | undefined>,
  manifest: string = LOCAL_MCP_MANIFEST,
  exists: (path: string) => boolean = existsSync,
): Record<string, string | undefined> {
  if (env.SPUR_MCP_PERSISTED_DOCUMENTS?.trim() || !exists(manifest)) return env;
  return { ...env, SPUR_MCP_PERSISTED_DOCUMENTS: manifest };
}
