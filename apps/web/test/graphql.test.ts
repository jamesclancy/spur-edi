import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as documents from '../src/gql/graphql';
import { GraphQLRequestError, operationName, readResponse, requestBody } from '../src/lib/graphql';
import { ShellMeQuery } from '../src/lib/me-query';

// Written by `pnpm --filter @spur/web codegen`, which turbo runs before test and build.
const manifest = JSON.parse(
  readFileSync(new URL('../src/gql/persisted-documents.json', import.meta.url), 'utf8'),
) as Record<string, string>;

describe('REQ-API-006 persisted documents', () => {
  it('REQ-API-006 the build emits a manifest with every document, keyed by its SHA-256 hash', () => {
    const docs = Object.values(documents).filter((d) => d instanceof documents.TypedDocumentString);
    expect(docs.length).toBeGreaterThan(0);
    expect(Object.keys(manifest)).toHaveLength(docs.length);
    for (const doc of docs) {
      const hash = String(doc.__meta__?.hash);
      expect(manifest[hash]).toBeDefined();
      expect(hash).toBe(
        `sha256:${createHash('sha256')
          .update(manifest[hash] ?? '')
          .digest('hex')}`,
      );
    }
  });

  it('REQ-API-006 production mode sends an operation by hash only', () => {
    const body = requestBody(ShellMeQuery, undefined, true);
    expect(body).toEqual({
      operationName: 'ShellMe',
      variables: {},
      documentId: ShellMeQuery.__meta__?.hash,
    });
    expect(body).not.toHaveProperty('query');
    expect(manifest[String((body as { documentId?: string }).documentId)]).toContain(
      'query ShellMe',
    );
  });

  it('REQ-API-006 development mode sends the document text', () => {
    const body = requestBody(ShellMeQuery, { x: 1 } as never, false);
    expect(body).toMatchObject({
      operationName: 'ShellMe',
      variables: { x: 1 },
      query: ShellMeQuery.toString(),
    });
  });

  it('REQ-API-006 a document without a hash is never sent in production mode', () => {
    const bare = new documents.TypedDocumentString('query Bare { me { user { id } } }');
    expect(() => requestBody(bare, undefined, true)).toThrow(/No persisted hash for Bare/);
    expect(operationName({ toString: () => '{ me { user { id } } }' })).toBeUndefined();
  });
});

describe('REQ-WEB-001 GraphQL responses', () => {
  it('REQ-WEB-001 data is returned, and errors become GraphQLRequestError', async () => {
    expect(await readResponse(Response.json({ data: { ok: true } }))).toEqual({ ok: true });
    const failed = readResponse(Response.json({ errors: [{ message: 'nope' }] }, { status: 403 }));
    await expect(failed).rejects.toBeInstanceOf(GraphQLRequestError);
    await expect(readResponse(new Response('bad', { status: 502 }))).rejects.toThrow(/502/);
  });
});
