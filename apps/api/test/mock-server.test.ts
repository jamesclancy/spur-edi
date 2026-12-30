import type { AddressInfo } from 'node:net';
import { mockOperations, schema } from '@spur/graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockYoga, startMockServer } from '../src/mock-server.ts';

describe('mock server over HTTP', () => {
  let server: Awaited<ReturnType<typeof startMockServer>>;
  let base: string;

  beforeAll(async () => {
    // Port 0: other builders run tests at the same time, so never a fixed port.
    server = await startMockServer(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('WP-008-AC9 GET /healthz returns 200', async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
  });

  it('WP-008-AC9 GraphiQL loads at /graphql', async () => {
    const response = await fetch(`${base}/graphql`, { headers: { accept: 'text/html' } });
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/graphiql/i);
  });

  it('WP-008-AC9 POST /graphql answers a query', async () => {
    const response = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ me { user { email } } }' }),
    });
    expect(await response.json()).toEqual({
      data: { me: { user: { email: 'ada@acme.example' } } },
    });
  });
});

describe('every operation through the Yoga instance in process', () => {
  // One Yoga instance shares one world, as the running mock server does.
  const yoga = createMockYoga();
  const operations = mockOperations(schema);

  it.each(operations.map((o) => [o.kind, o.field, o] as const))(
    'WP-008-AC6 WP-008-AC7 %s %s answers without errors',
    async (kind, field, op) => {
      const response = await yoga.fetch('http://yoga/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: op.document, variables: op.variables }),
      });
      const result = (await response.json()) as {
        data?: Record<string, { errors?: unknown[]; run?: { status: string } } | null>;
        errors?: unknown[];
      };
      expect(result.errors).toBeUndefined();
      const value = result.data?.[field];
      expect(value).not.toBeNull();
      // CR-091: signInOptions answers a scalar.
      if (value && typeof value === 'object' && 'errors' in value) expect(value.errors).toEqual([]);
      // REQ-API-009: long operations return a running Run at once.
      if (kind === 'mutation' && value && typeof value === 'object' && 'run' in value)
        expect(value.run?.status).toBe('RUNNING');
    },
  );
});
