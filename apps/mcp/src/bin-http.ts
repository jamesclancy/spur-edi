#!/usr/bin/env node
import { SystemClock } from '@spur/adapters-local';
import { ConfigError, parseHostedEnv } from './config.ts';
import { createHostedHandler } from './hosted.ts';
import { createTokenChecker } from './hosted-auth.ts';
import { serveHosted } from './hosted-node.ts';

// `spur-mcp-http`: the hosted MCP server on Node's http module, for local use (WP-819). It listens
// on SPUR_MCP_HTTP_HOST (default 127.0.0.1) and SPUR_MCP_HTTP_PORT (default 0, a free port).
// Diagnostics are one JSON line each, never with a token, a session id or payload content.

const line = (level: string, fields: Record<string, unknown>) =>
  process.stderr.write(`${JSON.stringify({ level, ...fields })}\n`);

try {
  const config = parseHostedEnv(process.env);
  const port = Number(process.env.SPUR_MCP_HTTP_PORT ?? '0');
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new ConfigError('SPUR_MCP_HTTP_PORT must be a port number');
  }
  const clock = new SystemClock();
  const handler = createHostedHandler({
    auth: config.auth,
    tokens: createTokenChecker(config.auth, { clock }),
    endpoint: config.endpoint,
    clock,
    callsPerMinute: config.callsPerMinute,
    allowedOrigins: config.allowedOrigins,
    log: (fields) => line('info', fields),
  });
  const served = await serveHosted(handler, {
    port,
    host: process.env.SPUR_MCP_HTTP_HOST ?? '127.0.0.1',
    origin: config.auth.resource.origin,
  });
  line('info', { message: 'spur-mcp-http listening', port: Number(served.url.port) });
} catch (error) {
  line('error', {
    message: error instanceof ConfigError ? error.message : 'spur-mcp-http could not start',
  });
  process.exitCode = 2;
}
