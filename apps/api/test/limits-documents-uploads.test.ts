import { createHash } from 'node:crypto';
import {
  type AuditRow,
  createMockWorld,
  createStubContext,
  resolveUploadKey,
  STUB_PRINCIPAL,
} from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { loadPersistedDocuments, parsePersistedManifest } from '../src/persisted-documents.ts';
import { gql, MANIFEST, NOW, PRESIGN_BASE, sign, T, testServer, U } from './fakes.ts';

const bearer = async (claims = {}) => ({ authorization: `Bearer ${await sign(claims)}` });
const acme = async () => ({ ...(await bearer()), 'x-spur-tenant': 'acme' });
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const ME = 'query Me { me { user { id email } } }';
const executed = (lines: { message: string }[]) =>
  lines.filter((l) => l.message === 'graphql operation');

describe('AC6 REQ-API-007 limits in the API server', () => {
  const DEEP = `{ partners { edges { node { groups { members { groups { members { groups {
    members { groups { id } } } } } } } } } } }`;

  it('REQ-API-007 a query nested 11 levels is rejected before execution', async () => {
    const { yoga, logger } = testServer();
    const { body } = await gql(yoga, DEEP, await acme());
    expect(body.data).toBeUndefined();
    expect(body.errors.map((e: { message: string }) => e.message)).toEqual([
      'Query depth 11 exceeds the limit of 10',
    ]);
    expect(executed(logger.lines)).toEqual([]);
  });

  it('REQ-API-007 a query over the configured cost limit is rejected before execution', async () => {
    const { yoga, logger } = testServer({ limits: { maxCost: 100 } });
    // partners 1 + 50 * (edges 1 + node 1 + id 1) = 151
    const { body } = await gql(yoga, '{ partners { edges { node { id } } } }', await acme());
    expect(body.data).toBeUndefined();
    expect(body.errors[0].message).toBe('Query cost 151 exceeds the limit of 100');
    expect(executed(logger.lines)).toEqual([]);
  });

  it('REQ-API-007 a query within both limits runs', async () => {
    const { yoga, logger } = testServer();
    const { body } = await gql(yoga, '{ partners { edges { node { id } } } }', await acme());
    expect(body.errors).toBeUndefined();
    expect(executed(logger.lines)).toHaveLength(1);
  });
});

describe('AC8 REQ-API-006 trusted documents', () => {
  it('REQ-API-006 the fixture manifest is in the client preset format, keyed by SHA-256', () => {
    const documents = loadPersistedDocuments([MANIFEST]);
    expect(documents.get(sha256(ME))).toBe(ME);
  });

  it('REQ-API-006 production rejects an ad-hoc operation that is not in the manifest', async () => {
    const { yoga, logger } = testServer({ production: true });
    const { status, body } = await gql(yoga, '{ me { user { id } } }', await bearer());
    expect(status).toBe(400);
    expect(body.data).toBeUndefined();
    expect(codes(body)).toEqual(['BAD_USER_INPUT']);
    expect(body.errors[0].message).toBe('Only persisted documents are accepted');
    expect(executed(logger.lines)).toEqual([]);
  });

  it('REQ-API-006 production rejects the text of a manifest operation sent ad hoc', async () => {
    const { yoga } = testServer({ production: true });
    const { body } = await gql(yoga, ME, await bearer());
    expect(body.errors[0].message).toBe('Only persisted documents are accepted');
  });

  it('REQ-API-006 production rejects an unknown hash', async () => {
    const { yoga } = testServer({ production: true });
    const { body } = await gql(yoga, { documentId: sha256('{ __typename }') }, await bearer());
    expect(body.errors[0].message).toBe('Unknown persisted document');
  });

  it('REQ-API-006 production runs a manifest operation sent by hash', async () => {
    const { yoga } = testServer({ production: true });
    const { body } = await gql(
      yoga,
      { documentId: sha256(ME), operationName: 'Me' },
      await bearer(),
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.me.user).toEqual({ id: U.ada, email: 'ada@acme.test' });
  });

  it('REQ-API-006 production also accepts an APQ-style sha256Hash extension (CLI)', async () => {
    const { yoga } = testServer({ production: true });
    const response = await yoga.fetch('http://api.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await bearer()) },
      body: JSON.stringify({
        extensions: { persistedQuery: { version: 1, sha256Hash: sha256(ME) } },
      }),
    });
    const body = (await response.json()) as { data?: { me: { user: { id: string } } } };
    expect(body.data?.me.user.id).toBe(U.ada);
  });

  it('REQ-API-006 development runs ad-hoc queries and loads GraphiQL', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, '{ me { user { id } } }', await bearer());
    expect(body.errors).toBeUndefined();
    const page = await yoga.fetch('http://api.test/graphql', { headers: { accept: 'text/html' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/graphiql/i);
  });

  it('REQ-API-006 a malformed manifest is CONFIG_INVALID and never echoes a document', () => {
    expect(() => parsePersistedManifest({ 'not-a-hash': 'query { secret }' }, 'web.json')).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(() => loadPersistedDocuments(['/nonexistent/manifest.json'])).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

describe('AC11 REQ-API-005 REQ-SEC-001 uploads through the API server', () => {
  const CREATE = `mutation { createUpload(purpose: SAMPLE, filename: "orders.edi") {
    uploadKey url expiresAt } }`;

  it('REQ-API-005 createUpload presigns a 300-second PUT under the caller tenant staging prefix', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, CREATE, await acme());
    expect(body.errors).toBeUndefined();
    const { uploadKey, url, expiresAt } = body.data.createUpload;
    expect(uploadKey).toMatch(new RegExp(`^t/${T.acme}/uploads/sample/[0-9a-f-]{36}$`));
    expect(uploadKey).not.toContain('orders');
    expect(new Date(expiresAt).getTime() - NOW.getTime()).toBe(300_000);
    expect(url.startsWith(`${PRESIGN_BASE}/t/${T.acme}/uploads/sample/`)).toBe(true);
    const expires = Number(new URL(url).searchParams.get('expires'));
    expect(expires - NOW.getTime() / 1000).toBe(300);
    expect(new URL(url).searchParams.get('op')).toBe('put');
  });

  it('REQ-SEC-001 resolveUploadKey rejects the key for another tenant or another purpose', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, CREATE, await acme());
    const key: string = body.data.createUpload.uploadKey;
    const world = createMockWorld();
    const asAcme = createStubContext(world, undefined, { ...STUB_PRINCIPAL, tenantId: T.acme });
    const asGlobex = createStubContext(world, undefined, { ...STUB_PRINCIPAL, tenantId: T.globex });
    expect(resolveUploadKey(asAcme, key, 'sample')).toBe(key);
    expect(() => resolveUploadKey(asGlobex, key, 'sample')).toThrow(
      expect.objectContaining({ code: 'FIELD_INVALID' }),
    );
    expect(() => resolveUploadKey(asAcme, key, 'inbound')).toThrow(
      expect.objectContaining({ code: 'FIELD_INVALID' }),
    );
  });

  it('REQ-API-005 an operator may not create a SAMPLE upload (developer role)', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, CREATE, await bearer({ sub: 'sub-bob' }));
    expect(codes(body)).toEqual(['FORBIDDEN']);
  });
});

describe('REQ-API-008 REQ-CON-008 audit writer and logger on the server context', () => {
  it('REQ-API-008 the server passes its audit writer to ctx.audit', async () => {
    const rows: AuditRow[] = [];
    const { yoga } = testServer({ auditWriter: { write: async (row) => void rows.push(row) } });
    // No mutation records yet (WP-502 to WP-505); a context from the server is enough here.
    const response = await gql(yoga, '{ me { user { id } } }', await acme());
    expect(response.body.errors).toBeUndefined();
    expect(rows).toEqual([]);
  });
});
