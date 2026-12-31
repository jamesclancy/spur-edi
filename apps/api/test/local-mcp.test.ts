import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LOCAL_MCP_MANIFEST, localApiEnv } from '../src/local-env.ts';
import { startLocalApi } from '../src/wiring.ts';
import { captureLogger } from './fakes.ts';

// WP-820 deliverable 5, AC6 (REQ-API-006, REQ-MCP-004): the local stack (`pnpm dev`,
// `pnpm dev:api`) loads the MCP server's manifest when the environment names none, so the stdio
// MCP server, which sends only persisted document ids, works against it.

const DOWN_DB = 'postgres://spur_app:dev-only@127.0.0.1:1/spur';
const COMMITTED = fileURLToPath(new URL('../../mcp/persisted-documents.json', import.meta.url));

/** One hash of the committed MCP manifest and its operation name. */
function mcpDocument(): { id: string; operationName: string } {
  const manifest = JSON.parse(readFileSync(COMMITTED, 'utf8')) as Record<string, string>;
  const [id, text] = Object.entries(manifest)[0] ?? ['', ''];
  return { id, operationName: /(?:query|mutation) (\w+)/.exec(text)?.[1] ?? '' };
}

describe('WP-820 AC6 the local stack defaults SPUR_MCP_PERSISTED_DOCUMENTS', () => {
  it('WP-820 AC6 the default is the committed apps/mcp/persisted-documents.json', () => {
    expect(LOCAL_MCP_MANIFEST).toBe(COMMITTED);
    expect(localApiEnv({ SPUR_DATABASE_URL: DOWN_DB })).toEqual({
      SPUR_DATABASE_URL: DOWN_DB,
      SPUR_MCP_PERSISTED_DOCUMENTS: COMMITTED,
    });
    // Blank counts as not named.
    expect(localApiEnv({ SPUR_MCP_PERSISTED_DOCUMENTS: ' ' }).SPUR_MCP_PERSISTED_DOCUMENTS).toBe(
      COMMITTED,
    );
  });

  it('WP-820 AC6 a named manifest is kept, and a missing default file adds nothing', () => {
    expect(
      localApiEnv({ SPUR_MCP_PERSISTED_DOCUMENTS: '/mine.json' }).SPUR_MCP_PERSISTED_DOCUMENTS,
    ).toBe('/mine.json');
    expect(localApiEnv({ A: '1' }, '/nowhere/mcp.json', () => false)).toEqual({ A: '1' });
  });

  it('WP-820 AC6 REQ-MCP-004 a local API started without the variable resolves an MCP document id', async () => {
    const { id, operationName } = mcpDocument();
    const ask = async (env: Record<string, string | undefined>) => {
      const api = await startLocalApi(env, captureLogger());
      try {
        const response = await api.yoga.fetch('http://api/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operationName, variables: {}, documentId: id }),
        });
        return JSON.stringify(await response.json());
      } finally {
        await api.close();
      }
    };
    // Without the manifest the id is unknown; with the default it runs and reaches auth.
    expect(await ask({ SPUR_DATABASE_URL: DOWN_DB })).toContain('Unknown persisted document');
    const answered = await ask(localApiEnv({ SPUR_DATABASE_URL: DOWN_DB }));
    expect(answered).not.toContain('Unknown persisted document');
    expect(answered).toContain('UNAUTHENTICATED');
  });
});
