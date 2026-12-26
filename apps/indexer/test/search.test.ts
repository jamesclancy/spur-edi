import { describe, expect, it, vi } from 'vitest';
import { indexerSearch } from '../src/search.ts';

// WP-604b deliverable 6: the indexer Lambda signs its OpenSearch requests under `aws`. The
// transport factory is wrapped so the test sees the signer options; the signer itself is tested
// in packages/adapters-aws (search-opensearch-sigv4.test.ts).

const calls = vi.hoisted(() => [] as unknown[][]);
vi.mock('@spur/adapters-aws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@spur/adapters-aws')>();
  return {
    ...actual,
    openSearchTransport: (...args: Parameters<typeof actual.openSearchTransport>) => {
      calls.push(args);
      return actual.openSearchTransport(...args);
    },
  };
});

const URL = 'https://search-spur-test.eu-west-1.es.amazonaws.com';
const fakeCredentials = async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'fake' });

describe('indexer search transport (WP-604b AC9)', () => {
  it('ADR-005 AC9 under aws the transport is signed for es in the region', () => {
    calls.length = 0;
    indexerSearch(
      { SPUR_RUNTIME: 'aws', SPUR_OPENSEARCH_URL: URL, SPUR_AWS_REGION: 'eu-west-1' },
      { getCredentials: fakeCredentials },
    );
    expect(calls).toEqual([
      [URL, { sigv4: { region: 'eu-west-1', getCredentials: fakeCredentials } }],
    ]);
  });

  it('REQ-SEC-004 REQ-CON-003 AC9 under aws an http URL or a missing region is CONFIG_INVALID', () => {
    expect(() =>
      indexerSearch({
        SPUR_RUNTIME: 'aws',
        SPUR_OPENSEARCH_URL: 'http://search.example',
        SPUR_AWS_REGION: 'eu-west-1',
      }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() => indexerSearch({ SPUR_RUNTIME: 'aws', SPUR_OPENSEARCH_URL: URL })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });

  it('AC10 outside aws the transport stays unsigned', () => {
    calls.length = 0;
    indexerSearch({ SPUR_OPENSEARCH_URL: 'http://127.0.0.1:9200' });
    indexerSearch({ SPUR_RUNTIME: 'local', SPUR_OPENSEARCH_URL: 'http://127.0.0.1:9200' });
    expect(calls).toEqual([
      ['http://127.0.0.1:9200', {}],
      ['http://127.0.0.1:9200', {}],
    ]);
  });

  it('REQ-CON-003 a missing URL is CONFIG_INVALID', () => {
    expect(() => indexerSearch({})).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});
