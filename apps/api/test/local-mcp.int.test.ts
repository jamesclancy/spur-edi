import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  createDbClient,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { localApiEnv } from '../src/local-env.ts';
import { startLocalServer } from '../src/node-adapter.ts';
import { type Api, startLocalApi } from '../src/wiring.ts';
import { captureLogger } from './fakes.ts';

// WP-820 AC6 (REQ-API-006, REQ-MCP-004): a local stack started as `pnpm dev:api` starts it, with no
// SPUR_MCP_PERSISTED_DOCUMENTS, against Testcontainers Postgres; the stdio MCP server (`spur-mcp`,
// apps/mcp/src/bin.ts) as a child process sends a tool call, and the call is answered.

const env = inject('env');
const MCP_BIN = fileURLToPath(new URL('../../mcp/src/bin.ts', import.meta.url));
/** The protocol version apps/mcp pins (REQ-MCP-001). */
const PROTOCOL = '2025-11-25';

const keyId = randomUUID();
const rawKey = generateApiKeyFor(keyId);
let owner: DbClient;
let api: Api;
let server: Server;
let apiUrl = '';

beforeAll(async () => {
  const database = `spur_local_mcp_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: env.pg.superuserPassword,
  });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.end();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  await withTenant(owner.db, SEED_IDS.tenants.acme, (tx) =>
    tx.insert(apiKey).values({
      id: keyId,
      tenantId: SEED_IDS.tenants.acme,
      name: 'local mcp',
      keyHash: hashApiKey(rawKey),
      scopes: ['viewer'],
      createdBy: SEED_IDS.users.admin,
    }),
  );
  const source = {
    SPUR_RUNTIME: 'memory',
    SPUR_DATABASE_URL: `postgres://spur_app:${env.pg.appPassword}@${env.pg.host}:${env.pg.port}/${database}`,
    SPUR_OIDC_ISSUER: `${env.oidc}/spur-local`,
    PORT: '0',
  };
  // As apps/api/src/local.ts starts it.
  api = await startLocalApi(localApiEnv(source), captureLogger());
  server = await startLocalServer({ graphql: api.yoga, port: 0, host: '127.0.0.1' });
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await api?.close();
  await owner?.close();
});

/** Sends `lines` to `spur-mcp` over stdio and collects JSON-RPC responses until `lastId` arrives. */
function stdio(
  lines: unknown[],
  lastId: number,
): Promise<{ responses: unknown[]; stderr: string }> {
  const child = spawn(process.execPath, [MCP_BIN], {
    env: { PATH: process.env.PATH ?? '', SPUR_API_URL: apiUrl, SPUR_API_KEY: rawKey },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const responses: unknown[] = [];
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      let newline = stdout.indexOf('\n');
      while (newline >= 0) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        if (line !== '') responses.push(JSON.parse(line) as unknown);
        if ((responses.at(-1) as { id?: number } | undefined)?.id === lastId) child.stdin.end();
        newline = stdout.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ responses, stderr });
    });
    for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);
  });
}

describe('WP-820 AC6 the stdio MCP server against a local stack', () => {
  it('WP-820 AC6 REQ-MCP-004 a local stack started without SPUR_MCP_PERSISTED_DOCUMENTS answers an MCP tool call over stdio', async () => {
    const { responses, stderr } = await stdio(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: PROTOCOL,
            capabilities: {},
            clientInfo: { name: 'b820', version: '1' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_partners', arguments: {} },
        },
      ],
      2,
    );
    const result = responses.find((r) => (r as { id?: number }).id === 2) as
      | { result?: { isError?: boolean; content?: { text?: string }[] } }
      | undefined;
    expect(result?.result?.isError ?? false).toBe(false);
    expect(result?.result?.content?.[0]?.text).toContain('spur-data');
    expect(result?.result?.content?.[0]?.text).toContain('"partners"');
    expect(stderr).not.toContain(rawKey);
  });
});
