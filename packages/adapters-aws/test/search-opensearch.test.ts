import { makeIndexDoc } from '@spur/ports/contract';
import { encodeCursor } from '@spur/search';
import { describe, expect, it } from 'vitest';
import {
  bootstrapSearchIndex,
  OpenSearchIndex,
  type OpenSearchTransport,
  openSearchTransport,
} from '../src/index.ts';

type Call = Parameters<OpenSearchTransport['request']>;

/** Records requests and answers with the queued responses (or a thrown error). */
function fakeTransport(responses: ({ body: unknown; statusCode?: number } | Error)[]) {
  const calls: Call[] = [];
  const transport: OpenSearchTransport = {
    async request(...args) {
      calls.push(args);
      const next = responses.shift() ?? { body: {} };
      if (next instanceof Error) throw next;
      return { body: next.body, statusCode: next.statusCode ?? 200 };
    },
  };
  return { transport, calls };
}

const TENANT = '0190a000-0000-7000-8000-00000000000a';
const WINDOW = { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' };

describe('OpenSearchIndex', () => {
  it('REQ-CON-003 needs a valid node URL or a transport', () => {
    expect(() => new OpenSearchIndex({})).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(() => new OpenSearchIndex({ node: 'not a url' })).toThrow(/node URL/);
    expect(new OpenSearchIndex({ node: 'http://127.0.0.1:9200' })).toBeInstanceOf(OpenSearchIndex);
    expect(openSearchTransport('http://127.0.0.1:9200')).toHaveProperty('request');
  });

  it('REQ-SRCH-002 search requests carry the tenant routing and filter', async () => {
    const { transport, calls } = fakeTransport([
      { body: { hits: { total: { value: 0 }, hits: [] } } },
      {
        body: {
          aggregations: { buckets: { buckets: [] }, errorsByCode: { buckets: [] } },
        },
      },
    ]);
    const index = new OpenSearchIndex({ transport });
    const after = encodeCursor([1, 'a']);
    expect(await index.query(TENANT, WINDOW, { first: 5, after })).toEqual({
      items: [],
      hasNextPage: false,
      totalCount: 0,
    });
    expect(await index.aggregate(TENANT, { ...WINDOW, bucket: 'hour' })).toEqual({
      buckets: [],
      errorsByCode: {},
    });
    for (const [params] of calls) {
      expect(params.method).toBe('POST');
      expect(params.path).toBe('/artifacts-*/_search');
      expect(params.querystring).toMatchObject({ routing: TENANT, ignore_unavailable: true });
      expect(JSON.stringify(params.body)).toContain(`{"term":{"tenantId":"${TENANT}"}}`);
    }
    expect(calls[0]?.[0].body).toMatchObject({ size: 6, search_after: [1, 'a'] });
  });

  it('section 7 bulk upsert uses external versions and tenant routing, ignoring stale writes', async () => {
    const doc = makeIndexDoc(TENANT, { version: 4 });
    const { transport, calls } = fakeTransport([
      {
        body: {
          errors: true,
          items: [{ index: { status: 409, error: { type: 'version_conflict_engine_exception' } } }],
        },
      },
    ]);
    await new OpenSearchIndex({ transport, refresh: 'wait_for' }).upsert([doc]);
    expect(calls[0]?.[0]).toMatchObject({
      method: 'POST',
      path: '/_bulk',
      querystring: { refresh: 'wait_for' },
    });
    expect(calls[0]?.[0].bulkBody?.[0]).toEqual({
      index: {
        _index: 'artifacts-2026.11',
        _id: doc.id,
        routing: TENANT,
        version: 4,
        version_type: 'external',
      },
    });
  });

  it('section 7 upsert of nothing sends nothing; refresh is off by default', async () => {
    const { transport, calls } = fakeTransport([{ body: { errors: false, items: [] } }]);
    const index = new OpenSearchIndex({ transport });
    await index.upsert([]);
    expect(calls).toHaveLength(0);
    await index.upsert([makeIndexDoc(TENANT)]);
    expect(calls[0]?.[0].querystring).toEqual({});
  });

  it('section 7 bulk item failures other than version conflicts throw INTERNAL', async () => {
    const { transport } = fakeTransport([
      {
        body: {
          errors: true,
          items: [
            { index: { status: 201 } },
            { index: { status: 400, error: { type: 'strict_dynamic_mapping_exception' } } },
          ],
        },
      },
    ]);
    const index = new OpenSearchIndex({ transport });
    const rejected = makeIndexDoc(TENANT);
    await expect(index.upsert([makeIndexDoc(TENANT), rejected])).rejects.toMatchObject({
      code: 'INTERNAL',
      details: {
        failedIds: [rejected.id],
        failures: [{ status: 400, type: 'strict_dynamic_mapping_exception' }],
      },
    });
  });

  it('section 7 transport errors become SpurError INTERNAL without request content', async () => {
    const error = Object.assign(new Error('boom PO-SECRET'), {
      name: 'ResponseError',
      meta: { statusCode: 503 },
    });
    const { transport } = fakeTransport([error, error, { body: 'garbage' }, new Error('x')]);
    const index = new OpenSearchIndex({ transport });
    const rejection = await index.query(TENANT, WINDOW, {}).catch((e: unknown) => e);
    expect(rejection).toMatchObject({
      code: 'INTERNAL',
      details: { operation: 'search', errorName: 'ResponseError', statusCode: 503 },
    });
    expect(JSON.stringify(rejection)).not.toContain('PO-SECRET');
    await expect(index.upsert([makeIndexDoc(TENANT)])).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(index.upsert([makeIndexDoc(TENANT)])).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(index.aggregate(TENANT, { ...WINDOW, bucket: 'day' })).rejects.toMatchObject({
      details: { operation: 'aggregate', statusCode: null },
    });
  });

  it('REQ-SRCH-002 invalid input fails before any request', async () => {
    const { transport, calls } = fakeTransport([]);
    const index = new OpenSearchIndex({ transport });
    await expect(index.query('', WINDOW, {})).rejects.toMatchObject({ code: 'FIELD_INVALID' });
    expect(calls).toHaveLength(0);
  });
});

describe('bootstrapSearchIndex', () => {
  const INSTALLED = { body: { _seq_no: 3, _primary_term: 1 } };
  const MISSING = { body: {}, statusCode: 404 };
  const CONFLICT = { body: {}, statusCode: 409 };
  const UNAVAILABLE = { body: {}, statusCode: 503 };
  /** The policy requests after the template, without their path. */
  const policyCalls = (calls: Call[]) =>
    calls.slice(1).map(([p]) => (p.querystring ? `${p.method} if_seq_no` : p.method));

  it('section 7 installs the template and creates the ISM policy', async () => {
    const { transport, calls } = fakeTransport([
      { body: {} },
      { body: { error: 'missing' }, statusCode: 404 },
      { body: {}, statusCode: 201 },
      INSTALLED,
    ]);
    await bootstrapSearchIndex(transport, { replicas: 0, shards: 1, retentionDays: 30 });
    expect(calls.map(([p]) => `${p.method} ${p.path}`)).toEqual([
      'PUT /_index_template/spur-artifacts',
      'GET /_plugins/_ism/policies/spur-artifacts-retention',
      'PUT /_plugins/_ism/policies/spur-artifacts-retention',
      'GET /_plugins/_ism/policies/spur-artifacts-retention',
    ]);
    expect(calls[0]?.[0].body).toMatchObject({ template: { settings: { number_of_replicas: 0 } } });
    expect(calls[1]?.[1]).toEqual({ ignore: [404, 503] });
    expect(calls[2]?.[0].querystring).toBeUndefined();
    expect(JSON.stringify(calls[2]?.[0].body)).toContain('"min_index_age":"30d"');
  });

  it('REQ-BLOB-003 updates an existing policy with its sequence number and defaults to 400 days', async () => {
    const { transport, calls } = fakeTransport([{ body: {} }, INSTALLED, { body: {} }, INSTALLED]);
    await bootstrapSearchIndex(transport);
    expect(calls[2]?.[0].querystring).toEqual({ if_seq_no: 3, if_primary_term: 1 });
    expect(JSON.stringify(calls[2]?.[0].body)).toContain('"min_index_age":"400d"');
  });

  it('REQ-ARC-002 waits while another process installs the policy, then replaces it', async () => {
    const { transport, calls } = fakeTransport([
      { body: {} },
      MISSING,
      CONFLICT,
      UNAVAILABLE,
      INSTALLED,
      { body: {} },
      INSTALLED,
    ]);
    await bootstrapSearchIndex(transport);
    expect(policyCalls(calls)).toEqual(['GET', 'PUT', 'GET', 'GET', 'PUT if_seq_no', 'GET']);
  });

  it('REQ-ARC-002 repeats a refused write and returns only once the policy is readable', async () => {
    const { transport, calls } = fakeTransport([
      { body: {} },
      MISSING,
      UNAVAILABLE,
      MISSING,
      { body: {}, statusCode: 201 },
      UNAVAILABLE,
      INSTALLED,
    ]);
    await bootstrapSearchIndex(transport);
    expect(policyCalls(calls)).toEqual(['GET', 'PUT', 'GET', 'PUT', 'GET', 'GET']);
  });

  it('REQ-ARC-002 gives up at the deadline with the last status', async () => {
    const { transport } = fakeTransport([{ body: {} }, ...Array(50).fill(UNAVAILABLE)]);
    await expect(bootstrapSearchIndex(transport, { policyTimeoutMs: 200 })).rejects.toMatchObject({
      code: 'INTERNAL',
      details: { operation: 'bootstrap', errorName: 'PolicyNotReady', statusCode: 503 },
    });
  });

  it('section 7 bootstrap failures throw INTERNAL', async () => {
    const { transport } = fakeTransport([new Error('down')]);
    await expect(bootstrapSearchIndex(transport)).rejects.toMatchObject({
      code: 'INTERNAL',
      details: { operation: 'bootstrap' },
    });
  });
});
