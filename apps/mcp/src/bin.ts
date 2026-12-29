#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SystemClock } from '@spur/adapters-local';
import { createSpurApiClient } from './client.ts';
import { ConfigError, parseMcpEnv } from './config.ts';
import { createSpurMcpServer, pinProtocolVersion } from './server.ts';

// `spur-mcp`: the MCP server over stdio (WP-816). stdout carries the protocol only; diagnostics go
// to stderr as one JSON line, never with the key, a URL or payload content.

const fail = (message: string) => {
  process.stderr.write(`${JSON.stringify({ level: 'error', message })}\n`);
  process.exitCode = 2;
};

try {
  const { endpoint, apiKey, root } = parseMcpEnv(process.env);
  const server = createSpurMcpServer({
    client: createSpurApiClient({ endpoint, apiKey }),
    clock: new SystemClock(),
    mode: 'stdio',
    ...(root === undefined ? {} : { root }),
    // SPEC-Q-1009: one line per local tool call (tool, call id, outcome), never its path or result.
    log: (line) => process.stderr.write(`${JSON.stringify({ level: 'info', ...line })}\n`),
  });
  await server.connect(pinProtocolVersion(new StdioServerTransport()));
} catch (error) {
  fail(error instanceof ConfigError ? error.message : 'spur-mcp could not start');
}
