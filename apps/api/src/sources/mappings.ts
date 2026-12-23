import {
  type Database,
  type GrammarsRepository,
  type MappingRow,
  type MappingsRepository,
  type MappingTestCaseRow,
  type MappingVersionSummary,
  type TenantTx,
  withTenant,
} from '@spur/db';
import { type Editype, isSpurError, newId } from '@spur/domain';
import { type GrammarDocument, grammarSource } from '@spur/grammar';
import {
  apiError,
  type MappingCaseRun,
  type MappingRec,
  type MappingsSource,
  type MappingTestCaseRec,
  type MappingTestRun,
  type MappingTestsSource,
  type MappingVersionRec,
  mappingAudit,
  mappingImage,
  mappingTestCaseAudit,
  type UserErrorShape,
} from '@spur/graphql';
import type { BlobStore, Clock, ScriptRuntime } from '@spur/ports';
import { compileMapping } from '@spur/script-runtime';
import {
  type MappingTestCaseResult,
  parseCtxFixture,
  runMappingTests,
  type UsageWarning,
} from '@spur/script-runtime/test-bench';
import {
  type ConfigPublisher,
  compileOrRefuse,
  Refused,
  readBlob,
  refusable,
  tenantOf,
} from './config-shared.ts';
import { storedBody } from './grammars.ts';

/** The entry file name compile errors and script errors report (the test bench's default). */
export const MAPPING_ENTRY_PATH = 'mapping.ts';
/** Largest test-case file copied from staging (SPEC-Q-250). */
export const TEST_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** `expected_blob_key` of a case with no expected file; the column is not null (SPEC-Q-250). */
export const NO_EXPECTED_FILE = '';

export interface MappingsDeps {
  db: Database;
  mappings: MappingsRepository;
  grammars: GrammarsRepository;
  blobs: Pick<BlobStore, 'get' | 'put' | 'presignGet'>;
  clock: Clock;
  publisher: ConfigPublisher;
  /** The sandbox the test bench opens one session of per run (WP-202, WP-529). */
  runtime: ScriptRuntime;
}

const toVersion = (v: MappingVersionSummary): MappingVersionRec => ({
  id: v.id,
  mappingId: v.mappingId,
  version: v.version,
  status: v.status as MappingVersionRec['status'],
  source: v.source,
  sdkVersion: v.sdkVersion,
  sourceHash: v.sourceHash,
  notes: v.notes,
  createdById: v.createdBy,
  createdAt: v.createdAt.toISOString(),
});

const toCase = (c: MappingTestCaseRow): MappingTestCaseRec => ({
  id: c.id,
  name: c.name,
  ctxFixture: c.ctxFixture,
  inputKey: c.inputBlobKey,
  ...(c.expectedBlobKey === NO_EXPECTED_FILE ? {} : { expectedKey: c.expectedBlobKey }),
});

function toMapping(
  row: MappingRow,
  versions: MappingVersionSummary[],
  cases: MappingTestCaseRow[],
): MappingRec {
  const own = versions.filter((v) => v.mappingId === row.id).map(toVersion);
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    fromEditype: row.fromEditype as Editype,
    fromMessageType: row.fromMessageType,
    toEditype: row.toEditype as Editype,
    toMessageType: row.toMessageType,
    currentVersionId: row.currentVersionId,
    draftVersionId: own.find((v) => v.status === 'draft')?.id ?? null,
    versions: own,
    testCases: cases.filter((c) => c.mappingId === row.id).map(toCase),
  };
}

/** A compile diagnostic as a user error, its position in `field` (Q-236). */
const compileError = (d: {
  code: string;
  message: string;
  line: number;
  column: number;
}): UserErrorShape => ({
  field: ['input', 'source', String(d.line), String(d.column)],
  code: d.code,
  message: d.message,
});

const refuse = (field: string[], code: string, message: string): never => {
  throw new Refused([{ field, code, message }]);
};

/** The final key of a staged test file (Q-073): a new key per upload, so blobs stay write-once. */
export function testFileKey(
  tenantId: string,
  mappingId: string,
  caseId: string,
  file: 'input' | 'expected',
  stagedKey: string,
): string {
  // SPEC-Q-250: section 7 names `tests/<mappingId>/<caseId>/{input,expected}`; the upload id
  // is appended so a replaced file gets a new key.
  const uploadId = stagedKey.slice(stagedKey.lastIndexOf('/') + 1);
  return `t/${tenantId}/tests/${mappingId}/${caseId}/${file}/${uploadId}`;
}

/** A usage warning in the GraphQL `ValidationIssue` shape. */
const warningShape = (w: UsageWarning) => ({
  code: w.code,
  severity: w.severity,
  message: w.message,
  recordId: null,
  path: w.path ?? null,
  fieldAddr: w.fieldAddr ?? null,
  line: null,
  byteOffset: null,
});

/**
 * Mappings over Postgres for one request's tenant (WP-503). Every call runs in a `withTenant`
 * transaction (REQ-SEC-001); each mutation writes its audit row in that transaction
 * (REQ-API-008). Only `publish` changes the config snapshot (REQ-ARC-006).
 */
export function databaseMappingsSource(
  deps: MappingsDeps,
  principal: { tenantId: string | null; userId: string },
): MappingsSource {
  const { tenantId } = principal;
  const { db, mappings } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => withTenant(db, tenantOf(tenantId), fn);
  const load = async (tx: TenantTx, rows: MappingRow[]) => {
    const ids = rows.map((r) => r.id);
    const [versions, cases] = await Promise.all([
      mappings.versionsOf(tx, ids),
      mappings.testCasesOf(tx, ids),
    ]);
    return rows.map((r) => toMapping(r, versions, cases));
  };
  const one = async (tx: TenantTx, id: string) => {
    const rows = await mappings.getMany(tx, [id]);
    return rows.length === 0 ? null : ((await load(tx, rows))[0] as MappingRec);
  };

  /** Copies a staged test file to its final key; the user error when it cannot be read. */
  async function copyTestFile(
    mappingId: string,
    caseId: string,
    file: 'input' | 'expected',
    staged: string,
  ): Promise<string | UserErrorShape> {
    const field = ['input', file === 'input' ? 'inputUploadKey' : 'expectedUploadKey'];
    let bytes: Uint8Array | null;
    try {
      bytes = await readBlob(deps.blobs, staged, TEST_FILE_MAX_BYTES);
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'NOT_FOUND') throw error;
      return { field, code: 'NOT_FOUND', message: 'Nothing was uploaded to this key' };
    }
    if (bytes === null) {
      return {
        field,
        code: 'CONFIG_INVALID',
        message: `The file is larger than ${TEST_FILE_MAX_BYTES} bytes`,
      };
    }
    const tenant = tenantOf(tenantId);
    const key = testFileKey(tenant, mappingId, caseId, file, staged);
    try {
      await deps.blobs.put(key, bytes, {
        tenantId: tenant,
        artifactId: caseId,
        contentType: 'application/octet-stream',
      });
    } catch (error) {
      // The same upload saved again: the key already holds these bytes (write-once).
      if (!isSpurError(error) || error.code !== 'CONFLICT') throw error;
    }
    return key;
  }

  return {
    getMappings: (ids) =>
      inTenant(async (tx) => {
        const found = new Map(
          (await load(tx, await mappings.getMany(tx, ids))).map((m) => [m.id, m]),
        );
        return ids.map((id) => found.get(id) ?? null);
      }),
    getMappingVersions: (ids) =>
      inTenant(async (tx) => {
        const found = new Map(
          (await mappings.versionsById(tx, ids)).map((v) => [v.id, toVersion(v)]),
        );
        return ids.map((id) => found.get(id) ?? null);
      }),
    list: (search) =>
      inTenant(async (tx) => load(tx, await mappings.list(tx, search ?? undefined))),

    async saveDraft(input, record) {
      // REQ-SCR-001, REQ-SEC-007: the import allowlist and the 1 MB limit are the compiler's.
      const compiled = await compileMapping({
        entry: { path: MAPPING_ENTRY_PATH, source: input.source },
      });
      // SPEC-Q-250: a draft that does not compile is not stored.
      if (!compiled.ok) return { errors: compiled.diagnostics.map(compileError) };
      return refusable(() =>
        inTenant(async (tx) => {
          const tenant = tenantOf(tenantId);
          const existing = input.mappingId === undefined ? null : await one(tx, input.mappingId);
          if (input.mappingId !== undefined && existing === null) {
            refuse(['input', 'mappingId'], 'NOT_FOUND', 'No such mapping');
          }
          if (await mappings.codeTaken(tx, input.code, existing?.id ?? null)) {
            refuse(['input', 'code'], 'CONFLICT', 'Another mapping has this code');
          }
          const fields = {
            code: input.code,
            name: input.name,
            fromEditype: input.fromEditype,
            fromMessageType: input.fromMessageType,
            toEditype: input.toEditype,
            toMessageType: input.toMessageType,
          };
          const id = existing?.id ?? newId(deps.clock);
          if (existing === null) {
            await mappings.insert(tx, { id, tenantId: tenant, ...fields, currentVersionId: null });
          } else {
            await mappings.update(tx, id, fields);
          }
          const oldDraft = existing?.versions.find((v) => v.id === existing.draftVersionId) ?? null;
          const write = {
            source: input.source,
            compiledJs: compiled.compiledJs,
            sourceMap: compiled.sourceMap,
            sdkVersion: compiled.sdkVersion,
            sourceHash: compiled.sourceHash,
            createdBy: principal.userId,
            createdAt: deps.clock.now(),
          };
          if (oldDraft !== null) {
            await mappings.updateDraft(tx, oldDraft.id, write);
          } else {
            await mappings.insertVersion(tx, {
              id: newId(deps.clock),
              tenantId: tenant,
              mappingId: id,
              version: Math.max(0, ...(existing?.versions ?? []).map((v) => v.version)) + 1,
              status: 'draft',
              notes: null,
              ...write,
            });
          }
          const saved = (await one(tx, id)) as MappingRec;
          const draft = saved.versions.find((v) => v.id === saved.draftVersionId) ?? null;
          await record(
            mappingAudit(
              'saveMappingDraft',
              id,
              existing && mappingImage(existing, oldDraft),
              mappingImage(saved, draft),
            ),
            tx,
          );
          return saved;
        }),
      );
    },

    async upsertTestCase(input, record) {
      const mapping = await inTenant((tx) => one(tx, input.mappingId));
      if (mapping === null) return null;
      const existing =
        input.id === undefined ? null : (mapping.testCases.find((c) => c.id === input.id) ?? null);
      if (input.id !== undefined && existing === null) {
        return {
          errors: [
            {
              field: ['input', 'id'],
              code: 'NOT_FOUND',
              message: 'No such test case of this mapping',
            },
          ],
        };
      }
      if (existing === null && input.inputKey === undefined) {
        return {
          errors: [
            {
              field: ['input', 'inputUploadKey'],
              code: 'CONFIG_INVALID',
              message: 'A new test case needs an input file',
            },
          ],
        };
      }
      // Q-016, Q-227: the test bench's strict fixture schema.
      const fixture = parseCtxFixture(input.ctxFixture ?? existing?.ctxFixture ?? {});
      if (!fixture.ok) {
        return {
          errors: fixture.issues.map((i) => ({
            field: ['input', 'ctxFixture', ...(i.path === '(fixture)' ? [] : i.path.split('.'))],
            code: 'CONFIG_INVALID',
            message: i.message,
          })),
        };
      }
      const caseId = existing?.id ?? newId(deps.clock);
      const keys: { input?: string; expected?: string } = {};
      const errors: UserErrorShape[] = [];
      for (const file of ['input', 'expected'] as const) {
        const staged = file === 'input' ? input.inputKey : input.expectedKey;
        if (staged === undefined) continue;
        const copied = await copyTestFile(mapping.id, caseId, file, staged);
        if (typeof copied === 'string') keys[file] = copied;
        else errors.push(copied);
      }
      if (errors.length > 0) return { errors };

      return inTenant(async (tx) => {
        const row = {
          name: input.name,
          inputBlobKey: keys.input ?? (existing?.inputKey as string),
          expectedBlobKey: keys.expected ?? existing?.expectedKey ?? NO_EXPECTED_FILE,
          // The fixture as the client sent it; the bench applies its defaults at run time.
          ctxFixture: (input.ctxFixture ?? existing?.ctxFixture ?? {}) as Record<string, unknown>,
        };
        if (existing === null) {
          await mappings.insertTestCase(tx, {
            id: caseId,
            tenantId: tenantOf(tenantId),
            mappingId: mapping.id,
            ...row,
          });
        } else {
          await mappings.updateTestCase(tx, caseId, row);
        }
        const saved = toCase({
          id: caseId,
          tenantId: tenantOf(tenantId),
          mappingId: mapping.id,
          ...row,
        });
        await record(mappingTestCaseAudit(mapping.id, existing, saved), tx);
        return { ok: saved };
      });
    },

    async publish(mappingId, publish, record) {
      const tenant = tenantOf(tenantId);
      const result = await refusable(() =>
        inTenant(async (tx) => {
          const mapping = await one(tx, mappingId);
          if (mapping === null) return null;
          const draft = mapping.versions.find((v) => v.id === mapping.draftVersionId);
          if (draft?.id !== publish.draftVersionId || draft.sourceHash !== publish.sourceHash) {
            refuse(
              ['mappingId'],
              'CONFLICT',
              'The draft changed while its tests ran; test and publish again',
            );
          }
          const before = mappingImage(mapping, draft as MappingVersionRec);
          await mappings.publishVersion(tx, publish.draftVersionId, publish.notes);
          await mappings.setCurrentVersion(tx, mappingId, publish.draftVersionId);
          await compileOrRefuse(deps.publisher, tx, tenant, ['mappingId']);
          const published = (await one(tx, mappingId)) as MappingRec;
          const version = published.versions.find((v) => v.id === publish.draftVersionId) ?? null;
          await record(
            mappingAudit(
              'publishMapping',
              mappingId,
              before,
              mappingImage(
                published,
                version,
                publish.override === null
                  ? {}
                  : {
                      overrideReason: publish.override.reason,
                      failedCaseIds: publish.override.failedCaseIds,
                    },
              ),
            ),
            tx,
          );
          return published;
        }),
      );
      if ('ok' in result && result.ok === null) return null;
      if ('ok' in result) await deps.publisher.publish(tenant);
      return result as { ok: MappingRec } | { errors: UserErrorShape[] };
    },
  };
}

/**
 * The tenant's published grammars and the shared packs as one source (Q-242 point 1 for the
 * API: no folder grammars). A versionless lookup takes the highest version; a tenant's own
 * version of a shared message type is numbered above the pack's (SPEC-Q-245). Drafts do not take
 * part (SPEC-Q-250).
 */
async function publishedGrammars(tx: TenantTx, grammars: GrammarsRepository) {
  const rows = (await grammars.list(tx, {})).filter((r) => r.status === 'published');
  const byId = new Map(rows.map((r) => [r.id, r]));
  return grammarSource(
    rows.map((r) => {
      const base = r.extendsId === null ? null : (byId.get(r.extendsId) ?? null);
      return storedBody(r.body as Record<string, unknown>, r, base) as unknown as GrammarDocument;
    }),
  );
}

/** A bench result as a `MappingTestCaseResult` of the case it ran. */
function caseRun(result: MappingTestCaseResult, testCase: MappingTestCaseRec): MappingCaseRun {
  const e = result.error;
  return {
    testCase,
    passed: result.passed,
    diff: result.diff,
    error:
      e === null
        ? null
        : {
            code: e.code,
            message: e.message,
            file: e.file ?? null,
            line: e.line ?? null,
            column: e.column ?? null,
          },
    output: result.output,
  };
}

/**
 * The test bench over Postgres, the blob store and the script runtime (WP-503, REQ-SCR-011). One
 * `run` reads the version and its cases, then runs every case through WP-205 on one sandbox
 * session, which the bench closes when the run ends. Compile errors reach the caller as each
 * case's `error` (the bench puts the first diagnostic there); the schema has no other field.
 */
export function databaseMappingTestsSource(
  deps: Pick<MappingsDeps, 'db' | 'mappings' | 'grammars' | 'blobs' | 'runtime'>,
  tenantId: string | null,
): MappingTestsSource {
  const read = async (key: string) => {
    const bytes = await readBlob(deps.blobs, key, TEST_FILE_MAX_BYTES);
    if (bytes === null) throw apiError('CONFLICT', 'A test case file is too large to run');
    return bytes;
  };
  return {
    fileUrl: (key, ttlSeconds) => deps.blobs.presignGet(key, ttlSeconds),
    async run(mapping, draft) {
      const versionId = draft ? mapping.draftVersionId : mapping.currentVersionId;
      if (versionId === null) {
        throw apiError(
          'CONFLICT',
          draft ? 'The mapping has no draft' : 'The mapping has no published version',
        );
      }
      const loaded = await withTenant(deps.db, tenantOf(tenantId), async (tx) => ({
        version: await deps.mappings.version(tx, versionId),
        grammars: await publishedGrammars(tx, deps.grammars),
      }));
      if (loaded.version === null) throw apiError('CONFLICT', 'The mapping version is gone');
      const cases = await Promise.all(
        mapping.testCases.map(async (c) => ({
          id: c.id,
          name: c.name,
          input: await read(c.inputKey as string),
          expected: c.expectedKey === undefined ? null : await read(c.expectedKey),
          ctxFixture: c.ctxFixture,
        })),
      );
      const byId = new Map(mapping.testCases.map((c) => [c.id, c]));
      try {
        const report = await runMappingTests({
          mapping: {
            source: loaded.version.source,
            path: MAPPING_ENTRY_PATH,
            from: { editype: mapping.fromEditype, messageType: mapping.fromMessageType },
            to: { editype: mapping.toEditype, messageType: mapping.toMessageType },
          },
          cases,
          grammars: loaded.grammars,
          runtime: deps.runtime,
        });
        return {
          cases: report.cases.map((r) => caseRun(r, byId.get(r.id) as MappingTestCaseRec)),
          warnings: report.warnings.map(warningShape),
        } satisfies MappingTestRun;
      } catch (error) {
        // A `from` or `to` grammar that is missing or invalid fails every case, with the reason.
        if (!isSpurError(error) || error.code !== 'GRAMMAR_INVALID') throw error;
        return {
          cases: mapping.testCases.map((testCase) => ({
            testCase,
            passed: false,
            diff: null,
            error: {
              code: 'GRAMMAR_INVALID',
              message: error.message,
              file: null,
              line: null,
              column: null,
            },
            output: null,
          })),
          warnings: [],
        };
      }
    },
  };
}
