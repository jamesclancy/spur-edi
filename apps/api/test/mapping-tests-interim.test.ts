import { MOCK_TEST_IDS } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { gql, sign, testServer } from './fakes.ts';

const headers = async () => ({
  authorization: `Bearer ${await sign({})}`,
  'x-spur-tenant': 'acme',
});

describe('AC5 CR-027 the API server returns interim test bench values', () => {
  it('CR-027 REQ-API-005 test case download urls are null and nothing is audited', async () => {
    const { yoga, world } = testServer();
    const { body } = await gql(
      yoga,
      `{ mapping(id: "${MOCK_TEST_IDS.mapping}") { testCases { inputDownloadUrl expectedDownloadUrl } } }`,
      await headers(),
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.mapping.testCases).toEqual(
      Array(3).fill({ inputDownloadUrl: null, expectedDownloadUrl: null }),
    );
    const audits = Object.values(world.data).flatMap((d) => d.auditEvents);
    expect(audits.some((e) => e.action === 'downloadMappingTestFile')).toBe(false);
  });

  it('CR-027 REQ-SCR-011 testMapping returns null outputs and no warnings', async () => {
    const { yoga } = testServer();
    const { body } = await gql(
      yoga,
      `mutation { testMapping(mappingId: "${MOCK_TEST_IDS.mapping}", draft: true) {
        passed failed cases { passed output error { code } } warnings { code }
      } }`,
      await headers(),
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.testMapping).toEqual({
      passed: 3,
      failed: 0,
      cases: Array(3).fill({ passed: true, output: null, error: null }),
      warnings: [],
    });
  });
});
