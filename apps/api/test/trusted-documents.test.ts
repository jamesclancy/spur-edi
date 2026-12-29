import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseApiEnv } from '../src/config.ts';
import {
  isMcpDocument,
  loadPersistedDocumentSet,
  loadPersistedDocuments,
  parsePersistedManifest,
} from '../src/persisted-documents.ts';
import { gql, hashOf, MANIFEST, sign, testServer } from './fakes.ts';

const acme = async () => ({ authorization: `Bearer ${await sign()}`, 'x-spur-tenant': 'acme' });
const executed = (lines: { message: string }[]) =>
  lines.filter((l) => l.message === 'graphql operation');

const ME = 'query Me { me { user { id email } } }';
const AC7 =
  'query Partners { partners(first: 50) { edges { node { groups { members { id } } } } } }';
const DOWN = 'postgres://spur_app:dev-only@127.0.0.1:1/spur';

describe('AC8 REQ-API-006 trusted documents', () => {
  it('REQ-API-006 the fixture manifest is in the codegen persistedDocuments format', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Record<string, string>;
    for (const [id, text] of Object.entries(manifest)) expect(id).toBe(`sha256:${hashOf(text)}`);
    expect(loadPersistedDocuments([MANIFEST]).get(hashOf(ME))).toBe(ME);
  });

  it('REQ-API-006 production rejects an operation not in the manifest', async () => {
    const { yoga, logger } = testServer({ production: true });
    const { status, body } = await gql(yoga, '{ me { user { id } } }', await acme());
    expect(status).toBe(400);
    expect(body.data).toBeUndefined();
    expect(body.errors.map((e: { message: string }) => e.message)).toEqual([
      'Only persisted documents are accepted',
    ]);
    expect(executed(logger.lines)).toEqual([]);
  });

  it('REQ-API-006 production rejects an unknown hash', async () => {
    const { yoga, logger } = testServer({ production: true });
    const { status, body } = await gql(yoga, { documentId: hashOf('{ me { user { id } } }') });
    expect(status).toBe(400);
    expect(body.errors[0].message).toBe('Unknown persisted document');
    expect(executed(logger.lines)).toEqual([]);
  });

  it('REQ-API-006 production rejects manifest text sent as an ad-hoc query', async () => {
    const { yoga } = testServer({ production: true });
    const { body } = await gql(yoga, ME, await acme());
    expect(body.errors[0].message).toBe('Only persisted documents are accepted');
  });

  it('REQ-API-006 production runs a manifest operation sent by hash', async () => {
    const { yoga } = testServer({ production: true });
    const { status, body } = await gql(yoga, { documentId: hashOf(ME) }, await acme());
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data.me.user.id).toBeTruthy();
  });

  it('AC7 REQ-API-007 Q-193 the AC7 query runs by hash through the server with the limit rule', async () => {
    const { yoga } = testServer({ production: true });
    const { body } = await gql(yoga, { documentId: hashOf(AC7) }, await acme());
    expect(body.errors).toBeUndefined();
    expect(body.data.partners.edges.length).toBeGreaterThan(0);
  });

  it('REQ-API-006 development runs ad-hoc queries and manifest operations by hash', async () => {
    const { yoga } = testServer();
    const adHoc = await gql(yoga, '{ me { user { id } } }', await acme());
    expect(adHoc.body.errors).toBeUndefined();
    expect(adHoc.body.data.me.user.id).toBeTruthy();
    const byHash = await gql(yoga, { documentId: hashOf(ME) }, await acme());
    expect(byHash.body.data.me.user.email).toBeTruthy();
  });

  it('REQ-API-006 development loads GraphiQL', async () => {
    const { yoga } = testServer();
    const page = await yoga.fetch('http://api.test/graphql', { headers: { accept: 'text/html' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/graphiql/i);
    const prod = testServer({ production: true }).yoga;
    const none = await prod.fetch('http://api.test/graphql', { headers: { accept: 'text/html' } });
    expect(await none.text()).not.toMatch(/graphiql/i);
  });
});

describe('AC8 REQ-API-006 REQ-CON-003 persisted-document configuration', () => {
  it('REQ-API-006 production refuses to start without SPUR_PERSISTED_DOCUMENTS', () => {
    expect(() => parseApiEnv({ SPUR_DATABASE_URL: DOWN, SPUR_ENV: 'production' })).toThrow(
      /SPUR_PERSISTED_DOCUMENTS/,
    );
    expect(() =>
      parseApiEnv({
        SPUR_DATABASE_URL: DOWN,
        SPUR_ENV: 'production',
        SPUR_PERSISTED_DOCUMENTS: ' , ',
      }),
    ).toThrow(/SPUR_PERSISTED_DOCUMENTS/);
  });

  it('REQ-API-006 manifest paths are a comma-separated list; development needs none', () => {
    expect(
      parseApiEnv({ SPUR_DATABASE_URL: DOWN, SPUR_PERSISTED_DOCUMENTS: 'web.json, cli.json' }),
    ).toMatchObject({ SPUR_PERSISTED_DOCUMENTS: ['web.json', 'cli.json'] });
    expect(parseApiEnv({ SPUR_DATABASE_URL: DOWN })).toMatchObject({
      SPUR_PERSISTED_DOCUMENTS: [],
    });
  });

  it('REQ-API-006 a manifest that is missing or malformed fails with CONFIG_INVALID, never echoing documents', () => {
    expect(() => loadPersistedDocuments(['/nonexistent/spur-manifest.json'])).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    const bad = () => parsePersistedManifest({ 'not-a-hash': 'query Secret { me { id } }' }, 'x');
    expect(bad).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(bad).not.toThrow(/Secret/);
  });

  it('REQ-API-006 Q-581 a manifest keyed by `sha256:<hex>`, as the web codegen writes it, loads', () => {
    const merged = parsePersistedManifest({ [`sha256:${hashOf(ME)}`]: ME }, 'web.json');
    expect([...merged.values()]).toEqual([ME]);
    const bad = () => parsePersistedManifest({ [`sha1:${hashOf(ME)}`]: ME }, 'web.json');
    expect(bad).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    const short = () => parsePersistedManifest({ 'sha256:abc': ME }, 'web.json');
    expect(short).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });

  it('REQ-API-006 Q-581 production runs a document by `sha256:<hex>` and by bare hex alike', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spur-q581-'));
    try {
      const path = join(dir, 'web.json');
      writeFileSync(path, JSON.stringify({ [`sha256:${hashOf(ME)}`]: ME }));
      const { yoga } = testServer({ production: true, manifests: [path] });
      for (const documentId of [`sha256:${hashOf(ME)}`, hashOf(ME)]) {
        const { status, body } = await gql(yoga, { documentId }, await acme());
        expect(body.errors).toBeUndefined();
        expect(status).toBe(200);
        expect(body.data.me.user.id).toBeTruthy();
      }
      const fixture = await gql(yoga, { documentId: `sha256:${hashOf(AC7)}` }, await acme());
      expect(fixture.body.errors).toBeUndefined();
      const other = await gql(yoga, { documentId: `md5:${hashOf(ME)}` }, await acme());
      expect(other.body.errors[0].message).toBe('Unknown persisted document');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REQ-API-006 manifests of the web and CLI builds are merged', () => {
    const cli = 'query Runs { runs { edges { node { id } } } }';
    const dir = mkdtempSync(join(tmpdir(), 'spur-wp517-'));
    try {
      const path = join(dir, 'cli.json');
      writeFileSync(path, JSON.stringify({ [hashOf(cli)]: cli }));
      const merged = loadPersistedDocuments([MANIFEST, path]);
      expect(merged.get(hashOf(cli))).toBe(cli);
      expect(merged.get(hashOf(ME))).toBe(ME);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REQ-API-006 REQ-MCP-004 WP-816 the MCP manifest loads beside the others and its hashes are recorded', () => {
    const mcp = 'query McpRuns { runs { edges { node { id } } } }';
    const dir = mkdtempSync(join(tmpdir(), 'spur-wp816-'));
    try {
      const path = join(dir, 'mcp.json');
      writeFileSync(path, JSON.stringify({ [`sha256:${hashOf(mcp)}`]: mcp, [hashOf(ME)]: ME }));
      const set = loadPersistedDocumentSet([MANIFEST], [path]);
      expect(set.documents.get(hashOf(mcp))).toBe(mcp);
      expect(set.documents.get(hashOf(AC7))).toBe(AC7);
      expect(isMcpDocument(set, `sha256:${hashOf(mcp)}`)).toBe(true);
      expect(isMcpDocument(set, hashOf(mcp))).toBe(true);
      // A document in both manifests counts as MCP (CR-094: conservative).
      expect(isMcpDocument(set, hashOf(ME))).toBe(true);
      expect(isMcpDocument(set, hashOf(AC7))).toBe(false);
      expect(isMcpDocument(set, 'not-a-hash')).toBe(false);
      expect(loadPersistedDocumentSet([MANIFEST], []).mcp.size).toBe(0);
      expect(
        parseApiEnv({ SPUR_DATABASE_URL: DOWN, SPUR_MCP_PERSISTED_DOCUMENTS: ' mcp.json , ' }),
      ).toMatchObject({ SPUR_MCP_PERSISTED_DOCUMENTS: ['mcp.json'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
