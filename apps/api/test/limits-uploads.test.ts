import {
  createMockWorld,
  createStubContext,
  resolveUploadKey,
  STUB_PRINCIPAL,
} from '@spur/graphql';
import { getIntrospectionQuery } from 'graphql';
import { describe, expect, it } from 'vitest';
import { gql, hashOf, NOW, PRESIGN_BASE, sign, T, testServer } from './fakes.ts';

const bearer = async (claims = {}) => ({ authorization: `Bearer ${await sign(claims)}` });
const acme = async () => ({ ...(await bearer()), 'x-spur-tenant': 'acme' });
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);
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

describe('AC6 REQ-API-007 introspection under the limits', () => {
  const DEEP_INTROSPECTION = `{ __schema { types { ${'fields { type { '.repeat(5)}name${' } }'.repeat(5)} } } }`;
  const SMALL_INTROSPECTION = '{ __schema { queryType { name } } }';

  it('REQ-API-007 REQ-API-006 production rejects introspection before execution', async () => {
    // Even a trusted document may not introspect in production.
    const { yoga, logger } = testServer({ production: true, documents: [SMALL_INTROSPECTION] });
    const { body } = await gql(yoga, { documentId: hashOf(SMALL_INTROSPECTION) }, await acme());
    expect(body.data).toBeUndefined();
    expect(body.errors[0].message).toMatch(/introspection/i);
    expect(executed(logger.lines)).toEqual([]);
  });

  it('REQ-API-007 production counts aliased __typename toward the cost limit', async () => {
    const aliases = Array.from({ length: 11 }, (_, i) => `t${i}: __typename`).join(' ');
    const source = `{ ${aliases} }`;
    const { yoga, logger } = testServer({
      production: true,
      limits: { maxCost: 10 },
      documents: [source],
    });
    const { body } = await gql(yoga, { documentId: hashOf(source) }, await acme());
    expect(body.errors[0].message).toBe('Query cost 11 exceeds the limit of 10');
    expect(executed(logger.lines)).toEqual([]);
  });

  it('REQ-API-007 development runs the standard introspection query', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, getIntrospectionQuery(), await acme());
    expect(body.errors).toBeUndefined();
    expect(body.data.__schema.queryType.name).toBe('Query');
  });

  it('REQ-API-007 development rejects deep introspection before execution', async () => {
    const { yoga, logger } = testServer();
    const { body } = await gql(yoga, DEEP_INTROSPECTION, await acme());
    expect(body.data).toBeUndefined();
    expect(body.errors[0].message).toMatch(/^Introspection cost \d+ exceeds the limit of 75000$/);
    expect(executed(logger.lines)).toEqual([]);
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
