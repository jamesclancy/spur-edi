import { createHash } from 'node:crypto';
import {
  type BundleEntities,
  type BundleIds,
  type BundleMappingExtras,
  type BundleMappingVersion,
  type ImportMappingDraft,
  type ImportMappingTestCase,
  readMappingExtras,
  type TenantTx,
} from '@spur/db';
import { canonicalJson, isSpurError, SpurError } from '@spur/domain';
import { type BaseLogger, type ConfigChangeRec, sourceDigest } from '@spur/graphql';
import type { BlobStore } from '@spur/ports';
import { parseCtxFixture } from '@spur/script-runtime/test-bench';
import { sameAuthoredVersion } from './bundle-recompile.ts';
import { readBlob } from './config-shared.ts';
import { NO_EXPECTED_FILE, TEST_FILE_MAX_BYTES, testFileKey } from './mappings.ts';

// WP-537 (Q-526, Q-582): the drafts and test cases a config bundle carries. The canonical diff
// of `@spur/graphql` compares entities only; this module compares a bundle mapping's draft and
// test case files with the target's, lists the new ones as changes of the mapping (so the diff
// hash covers them) and stores their files under new write-once keys. Changes, audit entries
// and logs hold sizes and SHA-256 hashes, never the draft source or file bytes (REQ-CON-008).

/** `ConfigChange.entityType` of a draft and of a test case a bundle adds. */
export const DRAFT_CHANGE_TYPE = 'mappingVersion';
export const TEST_CASE_CHANGE_TYPE = 'mappingTestCase';

/** A planned test case with its files, which go to the blob store before the transaction. */
export interface PlannedTestCase extends ImportMappingTestCase {
  input: Uint8Array;
  expected: Uint8Array;
}

/** What an import writes besides its entities, and how the preview lists it. */
export interface ExtrasPlan {
  /** One change per draft and test case written, after the entity changes. */
  changes: ConfigChangeRec[];
  drafts: ImportMappingDraft[];
  testCases: PlannedTestCase[];
}

export const EMPTY_PLAN: ExtrasPlan = { changes: [], drafts: [], testCases: [] };

/**
 * Ids chosen once per preview or apply: mappings the import creates and new test cases. The
 * apply plans twice (before storing the files, then under the import lock) with the same ids, so
 * the stored keys are the ones the rows name.
 */
export class ExtrasIds {
  readonly mappings = new Map<string, string>();
  readonly #cases = new Map<string, string>();
  readonly #newId: () => string;
  constructor(newId: () => string) {
    this.#newId = newId;
  }
  mapping(code: string): string {
    const id = this.mappings.get(code) ?? this.#newId();
    this.mappings.set(code, id);
    return id;
  }
  testCase(mapping: string, name: string): string {
    const k = JSON.stringify([mapping, name]);
    const id = this.#cases.get(k) ?? this.#newId();
    this.#cases.set(k, id);
    return id;
  }
}

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const fileImage = (bytes: Uint8Array) => ({ bytes: bytes.byteLength, sha256: sha256(bytes) });
const equalBytes = (a: Uint8Array | null, b: Uint8Array) =>
  a !== null && Buffer.from(a).equals(Buffer.from(b));

/** The change that lists a new draft: its version fields, the source only as hashes. */
function draftChange(mapping: string, v: BundleMappingVersion): ConfigChangeRec {
  return {
    entityType: DRAFT_CHANGE_TYPE,
    code: mapping,
    action: 'create',
    before: null,
    after: {
      mapping,
      version: v.version,
      status: 'draft',
      sdkVersion: v.sdkVersion,
      sourceHash: v.sourceHash,
      // Q-749: the source as its digest and length, as in the mapping audit images.
      ...sourceDigest(v.source),
      compiled: v.compiledJs !== null,
      notes: v.notes,
      // Covers every field but the compiled script and source map, which the import fills from
      // the source (Q-655) and the preview no longer computes (WP-720, Q-897).
      contentSha256: sha256(canonicalJson({ ...v, compiledJs: null, sourceMap: null })),
    },
  };
}

function testCaseChange(
  mapping: string,
  c: BundleMappingExtras['testCases'][number],
): ConfigChangeRec {
  return {
    entityType: TEST_CASE_CHANGE_TYPE,
    code: `${mapping}/${c.name}`,
    action: 'create',
    before: null,
    after: {
      mapping,
      name: c.name,
      ctxFixture: c.ctxFixture as ConfigChangeRec['after'],
      input: fileImage(c.input),
      expected: fileImage(c.expected),
    },
  };
}

/** A stored test file, or null when it is missing or over the limit. */
async function storedFile(blobs: Pick<BlobStore, 'get'>, key: string) {
  if (key === NO_EXPECTED_FILE) return null;
  try {
    return await readBlob(blobs, key, TEST_FILE_MAX_BYTES);
  } catch (error) {
    if (isSpurError(error) && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

/**
 * Compares the bundle's drafts and test case files with the target in the caller's tenant
 * transaction (WP-537). A draft the target lacks, or a test case whose name the target's mapping
 * lacks, is planned; an identical one is skipped; one that differs refuses the bundle with
 * CONFIG_INVALID naming the mapping (Q-217 point 2). `target` is the whole tenant as
 * `readConfig` gives it, before the import.
 */
export async function planMappingExtras(
  tx: TenantTx,
  input: {
    tenantId: string;
    bundleId: string;
    extras: readonly BundleMappingExtras[];
    target: { entities: BundleEntities; ids: BundleIds };
    blobs: Pick<BlobStore, 'get'>;
    ids: ExtrasIds;
  },
): Promise<ExtrasPlan> {
  if (input.extras.length === 0) return EMPTY_PLAN;
  const stored = await readMappingExtras(tx);
  const plan: ExtrasPlan = { changes: [], drafts: [], testCases: [] };
  const extras = [...input.extras].sort((a, b) => (a.mapping < b.mapping ? -1 : 1));
  for (const extra of extras) {
    const code = extra.mapping;
    const owner = `mappings ${code}`;
    if (extra.draft !== null) {
      const have = stored.drafts.get(code);
      if (have !== undefined) {
        // SPEC-Q-660: a draft with the same source and notes is the same draft, whichever
        // compiler release made the target's script; the target keeps its stored copy.
        if (!sameAuthoredVersion(have, extra.draft)) {
          throw new SpurError(
            'CONFIG_INVALID',
            `${owner} has a draft in this tenant that differs from the bundle's draft; publish or discard it first`,
          );
        }
      } else {
        const published = input.target.entities.mappings.find((m) => m.code === code);
        const versions = Array.isArray(published?.versions)
          ? (published.versions as { version: number }[])
          : [];
        const draftVersion = extra.draft.version;
        if (versions.some((v) => v.version >= draftVersion)) {
          throw new SpurError(
            'CONFIG_INVALID',
            `${owner} draft version ${draftVersion} is not above every published version in this tenant`,
          );
        }
        plan.drafts.push({ mapping: code, version: extra.draft });
        plan.changes.push(draftChange(code, extra.draft));
      }
    }
    const cases = [...extra.testCases].sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const c of cases) {
      // Q-016, Q-227: the test bench's strict fixture schema, as `upsertMappingTestCase` checks it.
      const fixture = parseCtxFixture(c.ctxFixture ?? {});
      if (!fixture.ok) {
        throw new SpurError(
          'CONFIG_INVALID',
          `${owner} test case ${c.name}: ctxFixture ${fixture.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
        );
      }
      const same = stored.testCases.filter((s) => s.mapping === code && s.name === c.name);
      if (same.length > 0) {
        let identical = false;
        for (const s of same) {
          if (canonicalJson(s.ctxFixture) !== canonicalJson(c.ctxFixture)) continue;
          if (!equalBytes(await storedFile(input.blobs, s.inputBlobKey), c.input)) continue;
          if (!equalBytes(await storedFile(input.blobs, s.expectedBlobKey), c.expected)) continue;
          identical = true;
          break;
        }
        if (identical) continue;
        throw new SpurError(
          'CONFIG_INVALID',
          `${owner} test case ${c.name} differs from the test case of that name in this tenant`,
        );
      }
      const mappingId = input.target.ids.mappings.get(code) ?? input.ids.mapping(code);
      const id = input.ids.testCase(code, c.name);
      const key = (file: 'input' | 'expected') =>
        testFileKey(input.tenantId, mappingId, id, file, input.bundleId);
      plan.testCases.push({
        mapping: code,
        id,
        name: c.name,
        ctxFixture: c.ctxFixture,
        inputBlobKey: key('input'),
        expectedBlobKey: key('expected'),
        input: c.input,
        expected: c.expected,
      });
      plan.changes.push(testCaseChange(code, c));
    }
  }
  return plan;
}

/**
 * Stores the planned test files under their new keys (REQ-BLOB-001: one object per file, before
 * the rows that name them commit). A key that already holds the file, from an apply that lost a
 * race, is kept: keys are write-once. Each key this call wrote is pushed to `stored` as soon as
 * it is written, so a caller whose import fails, here or later, can delete exactly those with
 * `deleteTestFiles` and never a key another apply wrote. Returns `stored`.
 */
export async function storeTestFiles(
  blobs: Pick<BlobStore, 'put'>,
  tenantId: string,
  plan: ExtrasPlan,
  stored: string[] = [],
): Promise<string[]> {
  for (const c of plan.testCases) {
    for (const [key, bytes] of [
      [c.inputBlobKey, c.input],
      [c.expectedBlobKey, c.expected],
    ] as const) {
      try {
        await blobs.put(key, bytes, {
          tenantId,
          artifactId: c.id,
          contentType: 'application/octet-stream',
        });
        stored.push(key);
      } catch (error) {
        if (!isSpurError(error) || error.code !== 'CONFLICT') throw error;
      }
    }
  }
  return stored;
}

/**
 * Deletes the test files of an import that rolled back (backlog #314 review), best effort: every
 * key is tried, a failure is logged with the key and the error code only, never file content
 * (REQ-CON-008), and the keys that could not be deleted are returned.
 */
export async function deleteTestFiles(
  blobs: Pick<BlobStore, 'delete'>,
  keys: readonly string[],
  logger?: BaseLogger,
): Promise<string[]> {
  const undeleted: string[] = [];
  for (const key of keys) {
    try {
      await blobs.delete(key);
    } catch (error) {
      undeleted.push(key);
      logger?.warn('bundle import test file not deleted after rollback', {
        key,
        code: isSpurError(error) ? error.code : 'INTERNAL',
      });
    }
  }
  return undeleted;
}
