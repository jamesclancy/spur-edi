import { randomUUID } from 'node:crypto';
import { describeSearchIndex, eventually, makeIndexDoc } from '@spur/ports/contract';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import {
  bootstrapSearchIndex,
  OpenSearchIndex,
  type OpenSearchTransport,
  openSearchTransport,
} from '../src/index.ts';

const url = inject('opensearchUrl');
const transport: OpenSearchTransport = openSearchTransport(url);

beforeAll(async () => {
  await bootstrapSearchIndex(transport, { replicas: 0 });
  // Idempotent: a second run replaces the template and policy.
  await bootstrapSearchIndex(transport, { replicas: 0 });
});

describeSearchIndex('opensearch adapter', async () => ({
  index: new OpenSearchIndex({ node: url, refresh: true }),
}));

describe('section 7 OpenSearch indices', () => {
  const index = new OpenSearchIndex({ transport, refresh: true });

  it('section 7 documents land in artifacts-YYYY.MM by createdAt with tenant routing', async () => {
    const tenantId = randomUUID();
    const oct = makeIndexDoc(tenantId, { createdAt: '2025-10-31T23:59:59.999Z' });
    const nov = makeIndexDoc(tenantId, { createdAt: '2025-11-01T00:00:00.000Z' });
    await index.upsert([oct, nov]);
    for (const [doc, name] of [
      [oct, 'artifacts-2025.10'],
      [nov, 'artifacts-2025.11'],
    ] as const) {
      const got = await transport.request(
        { method: 'GET', path: `/${name}/_doc/${doc.id}`, querystring: { routing: tenantId } },
        { ignore: [404] },
      );
      expect(got.statusCode, name).toBe(200);
      expect((got.body as { _routing?: string })._routing).toBe(tenantId);
      expect((got.body as { _version?: number })._version).toBe(doc.version);
    }
  });

  it('section 7 the template applies to new monthly indices: strict mapping, routing required', async () => {
    const doc = makeIndexDoc(randomUUID(), { createdAt: '2025-07-04T12:00:00.000Z' });
    await index.upsert([doc]);
    const mapping = await transport.request({ method: 'GET', path: '/artifacts-2025.07/_mapping' });
    const m = (mapping.body as Record<string, { mappings: Record<string, unknown> }>)[
      'artifacts-2025.07'
    ]?.mappings as {
      dynamic: string;
      _routing: unknown;
      properties: Record<string, { type: string; normalizer?: string }>;
    };
    expect(m.dynamic).toBe('strict');
    expect(m._routing).toEqual({ required: true });
    expect(m.properties.businessRef).toEqual({ type: 'keyword', normalizer: 'spur_lowercase' });
    expect(m.properties.filename?.type).toBe('text');

    const unknownField = await transport.request(
      {
        method: 'PUT',
        path: `/artifacts-2025.07/_doc/${randomUUID()}`,
        querystring: { routing: doc.tenantId },
        body: { ...doc, payload: 'UNB+UNOA' },
      },
      { ignore: [400] },
    );
    expect(unknownField.statusCode).toBe(400);
    const unrouted = await transport.request(
      { method: 'PUT', path: `/artifacts-2025.07/_doc/${randomUUID()}`, body: { ...doc } },
      { ignore: [400] },
    );
    expect(unrouted.statusCode).toBe(400);
  });

  it('REQ-BLOB-003 new monthly indices are managed by the retention policy', async () => {
    await index.upsert([makeIndexDoc(randomUUID(), { createdAt: '2025-03-10T00:00:00.000Z' })]);
    const policy = await transport.request({
      method: 'GET',
      path: '/_plugins/_ism/policies/spur-artifacts-retention',
    });
    const states = (policy.body as { policy: { states: { transitions: unknown[] }[] } }).policy
      .states;
    expect(states[0]?.transitions).toEqual([
      { state_name: 'delete', conditions: { min_index_age: '400d' } },
    ]);
    // ISM attaches the policy to a new index asynchronously.
    await eventually(async () => {
      const explain = await transport.request({
        method: 'GET',
        path: '/_plugins/_ism/explain/artifacts-2025.03',
      });
      const entry = (explain.body as Record<string, Record<string, unknown>>)['artifacts-2025.03'];
      expect(
        entry?.['index.plugins.index_state_management.policy_id'] ?? entry?.policy_id,
        JSON.stringify(explain.body),
      ).toBe('spur-artifacts-retention');
    }, 30_000);
  });
});
