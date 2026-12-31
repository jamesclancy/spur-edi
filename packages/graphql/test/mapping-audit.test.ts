import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mappingImage, sourceDigest } from '../src/config-audit.ts';
import { createContext } from '../src/context.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { MOCK_TEST_IDS } from '../src/mocks/mapping-tests.ts';
import type { MappingVersionRec } from '../src/records.ts';
import { createMockSources } from '../src/sources/mock.ts';
import { fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-901c: ids are random UUIDv7s, so the audit JSON's hex can hold any short string. The mock
// below lets a test force every new id to contain `caf`, which used to fail ~1% of runs.
const ids = vi.hoisted(() => ({ forced: false, n: 0 }));
vi.mock('@spur/domain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@spur/domain')>();
  return {
    ...actual,
    newId: (clock: Parameters<typeof actual.newId>[0]) => {
      if (!ids.forced) return actual.newId(clock);
      ids.n += 1;
      return `0190cafe-0000-7000-8000-${ids.n.toString(16).padStart(12, '0')}`;
    },
  };
});
afterEach(() => {
  ids.forced = false;
});

// WP-719 AC4 (Q-749): the audit images of `saveMappingDraft` and `publishMapping` carry the
// mapping source as its SHA-256 and byte length, never its text (REQ-API-008, REQ-CON-008).

const ACME = I.tenant[0] as string;
// WP-901c: the sentinel and `café` can never occur in an id, a timestamp or a hex digest, so
// finding either in an audit means the source leaked; `café` also makes bytes differ from length.
const SENTINEL = 'SOURCE_SENTINEL_7f3e';
const SOURCE = `export default "${SENTINEL} caf\u00e9";\n`;
const DIGEST = {
  sourceSha256: createHash('sha256').update(SOURCE, 'utf8').digest('hex'),
  sourceBytes: Buffer.byteLength(SOURCE, 'utf8'),
};

function adminContext() {
  const world = createMockWorld();
  const principal = { ...STUB_PRINCIPAL, role: 'admin' as const };
  const clock = fixedClock();
  return createContext({
    principal,
    clock,
    sources: createMockSources(world, ACME, clock, principal.userId),
    world,
  });
}

describe('WP-719 AC4 Q-749 mapping audit images hold the source digest', () => {
  it('WP-719 AC4 sourceDigest is the SHA-256 and the UTF-8 length of the source', () => {
    expect(sourceDigest(SOURCE)).toEqual(DIGEST);
    expect(DIGEST.sourceBytes).toBe(SOURCE.length + 1);
  });

  it('WP-719 AC4 REQ-API-008 mappingImage carries the digest and length instead of the source', () => {
    const version = {
      id: 'v1',
      version: 3,
      status: 'draft',
      sourceHash: DIGEST.sourceSha256,
      sdkVersion: '1.0.0',
      notes: null,
      source: SOURCE,
    } as unknown as MappingVersionRec;
    const mapping = {
      code: 'M',
      name: 'M',
      fromEditype: 'json',
      fromMessageType: 'a',
      toEditype: 'json',
      toMessageType: 'b',
      currentVersionId: null,
    } as const;
    const image = mappingImage(mapping, version);
    expect(image.version).toEqual({
      id: 'v1',
      version: 3,
      status: 'draft',
      sourceHash: DIGEST.sourceSha256,
      sdkVersion: '1.0.0',
      notes: null,
      ...DIGEST,
    });
    expectNoSourceText(JSON.stringify(image));
  });

  it('WP-719 AC4 REQ-API-008 the mock saveMappingDraft and publishMapping audits hold no source', async () => {
    await expectAuditsHoldNoSource();
  });

  it('WP-901c the audit check holds when every new id contains caf', async () => {
    ids.forced = true;
    await expectAuditsHoldNoSource();
    expect(ids.n).toBeGreaterThan(0);
  });
});

async function expectAuditsHoldNoSource(): Promise<void> {
  const ctx = adminContext();
  const saved = await run(
    `mutation ($source: String!) {
      saveMappingDraft(input: { code: "NEW", name: "New", fromEditype: X12, fromMessageType: "850",
        toEditype: EDIFACT, toMessageType: "ORDERS", source: $source }) { errors { code } }
    }`,
    { source: SOURCE },
    ctx,
  );
  expect(saved.errors).toBeUndefined();
  const draftAudit = ctx.data.auditEvents.at(-1);
  expect(draftAudit?.action).toBe('saveMappingDraft');
  expect(draftAudit?.after).toMatchObject({ version: DIGEST });
  const published = await run(
    `mutation ($id: ID!) { publishMapping(mappingId: $id, overrideReason: "gap") { errors { code } } }`,
    { id: MOCK_TEST_IDS.mapping },
    ctx,
  );
  expect(published.data?.publishMapping.errors).toEqual([]);
  const publishAudit = ctx.data.auditEvents.at(-1);
  expect(publishAudit?.action).toBe('publishMapping');
  expect(publishAudit?.after).toMatchObject({
    version: { sourceSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
  });
  for (const audit of [draftAudit, publishAudit]) expectNoSourceText(JSON.stringify(audit));
}

/** No `source` key and no piece of any mapping source: ours, or the fixtures' `export default`. */
function expectNoSourceText(json: string): void {
  expect(json).not.toContain('"source"');
  expect(json).not.toContain(SENTINEL);
  expect(json).not.toContain('caf\u00e9');
  expect(json).not.toContain('export default');
}
