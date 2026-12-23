import {
  type Database,
  type GrammarRow,
  type GrammarsRepository,
  type TenantTx,
  withTenant,
} from '@spur/db';
import { type Editype, isSpurError, newId } from '@spur/domain';
import {
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  type Issue,
  parseDocument,
} from '@spur/edi-core';
import {
  canonicalJson,
  type GrammarDocument,
  type GrammarRefString,
  grammarSource,
  loadGrammar,
  type StructureNode,
  sha256Hex,
  validateGrammar,
} from '@spur/grammar';
import {
  type GrammarRec,
  type GrammarsSource,
  grammarAudit,
  type ParseResultShape,
  type UserErrorShape,
  type ValidationIssueShape,
} from '@spur/graphql';
import type { BlobStore, Clock } from '@spur/ports';
import { parseDocuments } from '@spur/script-runtime/test-bench';
import {
  type ConfigPublisher,
  compileOrRefuse,
  isUniqueViolation,
  Refused,
  readBlob,
  refusable,
  tenantOf,
} from './config-shared.ts';

/** Largest sample `parseSample` reads (SPEC-Q-245). */
export const SAMPLE_MAX_BYTES = 10 * 1024 * 1024;

/** Code lists a sample's fields are checked against, by `code` (edi-core `CodeListSource`). */
export interface SampleCodeList {
  code: string;
  entries: Record<string, unknown>;
}

export interface GrammarsDeps {
  db: Database;
  grammars: GrammarsRepository;
  blobs: Pick<BlobStore, 'get'>;
  clock: Clock;
  publisher: ConfigPublisher;
  /** The tenant's code lists for field validation in `parseSample`. */
  codeLists(tx: TenantTx): Promise<SampleCodeList[]>;
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const ref = (g: Pick<GrammarRow, 'editype' | 'messageType' | 'version'>): GrammarRefString =>
  `${g.editype as Editype}/${g.messageType}@${g.version}`;

export function toGrammarRec(row: GrammarRow): GrammarRec {
  const body = row.body as Record<string, unknown>;
  return {
    id: row.id,
    editype: row.editype as Editype,
    messageType: row.messageType,
    version: row.version,
    status: row.status as GrammarRec['status'],
    shared: row.tenantId === null,
    extendsId: row.extendsId,
    title: text(body.title),
    description: text(body.description),
    body,
    checksum: row.checksum,
  };
}

/**
 * The body as stored: the row's identity wins over what the client sent, and `extends` names the
 * base row (SPEC-Q-245), so the body always resolves to the row it is stored in.
 */
export function storedBody(
  body: Record<string, unknown>,
  row: Pick<GrammarRow, 'editype' | 'messageType' | 'version'>,
  base: Pick<GrammarRow, 'editype' | 'messageType' | 'version'> | null,
): Record<string, unknown> {
  return {
    ...body,
    editype: row.editype,
    messageType: row.messageType,
    version: row.version,
    extends: base === null ? null : ref(base),
  };
}

/** `/records/BGM/fields/0` as GraphQL field path segments. */
const pointerSegments = (pointer: string): string[] =>
  pointer === ''
    ? []
    : pointer
        .slice(1)
        .split('/')
        .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));

/** The GRAMMAR_INVALID issues of a body as user errors pointing into `input.body`. */
function bodyErrors(error: unknown): UserErrorShape[] | null {
  if (!isSpurError(error) || error.code !== 'GRAMMAR_INVALID') return null;
  const issues = (error.details as { issues?: { path: string; message: string }[] } | undefined)
    ?.issues;
  if (!issues?.length)
    return [{ field: ['input', 'body'], code: 'GRAMMAR_INVALID', message: error.message }];
  return issues.map((i) => ({
    field: ['input', 'body', ...pointerSegments(i.path)],
    code: 'GRAMMAR_INVALID',
    message: i.message,
  }));
}

const refuse = (field: string[], code: string, message: string): never => {
  throw new Refused([{ field, code, message }]);
};

/** An edi-core issue in the GraphQL `ValidationIssue` shape (REQ-GRM-004). */
export function issueShape(i: Issue): ValidationIssueShape {
  return {
    code: i.code,
    severity: i.severity,
    message: i.message,
    recordId: i.recordId ?? null,
    path: i.nodePath ?? null,
    fieldAddr: i.field ?? null,
    line: i.segment ?? null,
    byteOffset: i.offset ?? null,
  };
}

/**
 * Grammars over Postgres for one request's tenant (WP-503). Every call runs in a `withTenant`
 * transaction: the tenant sees its own grammars and the shared packs and writes only its own
 * (REQ-SEC-001). Each mutation writes its audit row in the same transaction (REQ-API-008).
 */
export function databaseGrammarsSource(
  deps: GrammarsDeps,
  tenantId: string | null,
): GrammarsSource {
  const { db, grammars } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => withTenant(db, tenantOf(tenantId), fn);

  /** The row and its bases, requested grammar first. */
  async function chain(tx: TenantTx, row: GrammarRow): Promise<GrammarRow[]> {
    const rows = [row];
    for (let at = row; at.extendsId !== null && rows.length <= 32; ) {
      const [base] = await grammars.getMany(tx, [at.extendsId]);
      if (base === undefined || rows.some((r) => r.id === base.id)) break;
      rows.push(base);
      at = base;
    }
    return rows;
  }

  /** Grammar documents of a chain, each with its row's identity. */
  const documents = (rows: GrammarRow[]): GrammarDocument[] =>
    rows.map((r, i) => {
      const base = rows[i + 1] ?? null;
      return storedBody(r.body as Record<string, unknown>, r, base) as unknown as GrammarDocument;
    });

  return {
    getGrammars: (ids) =>
      inTenant(async (tx) => {
        const found = new Map(
          (await grammars.getMany(tx, ids)).map((r) => [r.id, toGrammarRec(r)]),
        );
        return ids.map((id) => found.get(id) ?? null);
      }),
    list: (filter) => inTenant(async (tx) => (await grammars.list(tx, filter)).map(toGrammarRec)),

    saveDraft: (input, record) =>
      refusable(() =>
        inTenant(async (tx) => {
          const tenant = tenantOf(tenantId);
          let existing: GrammarRow | null = null;
          if (input.id !== undefined) {
            existing = (await grammars.getMany(tx, [input.id]))[0] ?? null;
            if (existing === null) refuse(['input', 'id'], 'NOT_FOUND', 'No such grammar');
            const row = existing as GrammarRow;
            if (row.tenantId === null || row.status !== 'draft') {
              refuse(
                ['input', 'id'],
                'CONFLICT',
                'A published grammar is never edited; save a new draft',
              );
            }
            if (row.editype !== input.editype || row.messageType !== input.messageType) {
              refuse(
                ['input', 'messageType'],
                'CONFLICT',
                'A draft keeps its editype and message type',
              );
            }
          } else if ((await grammars.draftOf(tx, input.editype, input.messageType)) !== null) {
            refuse(
              ['input', 'id'],
              'CONFLICT',
              'This message type already has a draft; save that draft by id',
            );
          }

          let base: GrammarRow | null = null;
          if (input.extendsId !== undefined) {
            // Row-level security hides other tenants' grammars: they are simply not found.
            base = (await grammars.getMany(tx, [input.extendsId]))[0] ?? null;
            if (base === null) {
              refuse(
                ['input', 'extendsId'],
                'NOT_FOUND',
                'No grammar of this tenant or the shared packs has this id',
              );
            }
            if ((base as GrammarRow).editype !== input.editype) {
              refuse(
                ['input', 'extendsId'],
                'CONFIG_INVALID',
                'The base grammar has another editype',
              );
            }
            if ((base as GrammarRow).id === existing?.id) {
              refuse(['input', 'extendsId'], 'CONFIG_INVALID', 'A grammar cannot extend itself');
            }
          }

          const identity = {
            editype: input.editype,
            messageType: input.messageType,
            version:
              existing?.version ??
              (await grammars.maxVersion(tx, input.editype, input.messageType)) + 1,
          };
          const body = storedBody(input.body, identity, base);
          try {
            validateGrammar(body);
          } catch (error) {
            const errors = bodyErrors(error);
            if (errors === null) throw error;
            throw new Refused(errors);
          }
          const row: GrammarRow = {
            id: existing?.id ?? newId(deps.clock),
            tenantId: tenant,
            ...identity,
            status: 'draft',
            extendsId: base?.id ?? null,
            body,
            checksum: sha256Hex(canonicalJson(body)),
          };
          // The overlay must resolve against its bases (REQ-GRM-002).
          const bases = base === null ? [] : await chain(tx, base);
          try {
            loadGrammar(ref(row), grammarSource(documents([row, ...bases])));
          } catch (error) {
            if (!isSpurError(error) || error.code !== 'GRAMMAR_INVALID') throw error;
            refuse(['input', 'extendsId'], 'GRAMMAR_INVALID', error.message);
          }
          try {
            if (existing === null) await grammars.insert(tx, row);
            else await grammars.updateDraft(tx, row.id, { ...row, body });
          } catch (error) {
            if (!isUniqueViolation(error)) throw error;
            refuse(
              ['input', 'messageType'],
              'CONFLICT',
              'Another draft of this message type was saved at the same time',
            );
          }
          const saved = toGrammarRec(row);
          await record(
            grammarAudit(
              'saveGrammarDraft',
              existing === null ? null : toGrammarRec(existing),
              saved,
            ),
            tx,
          );
          return saved;
        }),
      ),

    async publish(id, record) {
      const tenant = tenantOf(tenantId);
      const result = await refusable(() =>
        inTenant(async (tx) => {
          const row = (await grammars.getMany(tx, [id]))[0];
          if (row === undefined) return null;
          if (row.tenantId === null || row.status !== 'draft') {
            refuse(
              ['id'],
              'CONFLICT',
              'Only a draft can be published; published grammars are immutable',
            );
          }
          if (row.extendsId !== null) {
            const [base] = await grammars.getMany(tx, [row.extendsId]);
            if (base?.status !== 'published') {
              refuse(['id'], 'CONFIG_INVALID', 'Publish the base grammar first');
            }
          }
          if ((await grammars.maxVersion(tx, row.editype, row.messageType)) !== row.version) {
            refuse(['id'], 'CONFLICT', 'A later version of this message type exists');
          }
          const before = toGrammarRec(row);
          await grammars.publish(tx, id);
          const published: GrammarRec = { ...before, status: 'published' };
          await compileOrRefuse(deps.publisher, tx, tenant, ['id']);
          await record(grammarAudit('publishGrammar', before, published), tx);
          return published;
        }),
      );
      if ('ok' in result && result.ok === null) return null;
      if ('ok' in result) await deps.publisher.publish(tenant);
      return result as { ok: GrammarRec } | { errors: UserErrorShape[] };
    },

    async parseSample(grammarId, uploadKey) {
      const loaded = await inTenant(async (tx) => {
        const row = (await grammars.getMany(tx, [grammarId]))[0];
        if (row === undefined) return null;
        return { rows: await chain(tx, row), codeLists: await deps.codeLists(tx) };
      });
      if (loaded === null) return null;
      const bytes = await readBlob(deps.blobs, uploadKey, SAMPLE_MAX_BYTES);
      if (bytes === null) {
        return failedParse(
          'SAMPLE_TOO_LARGE',
          `The sample is larger than ${SAMPLE_MAX_BYTES} bytes`,
        );
      }
      const top = loaded.rows[0] as GrammarRow;
      let grammar: ReturnType<typeof loadGrammar>['compiled'];
      try {
        grammar = loadGrammar(ref(top), grammarSource(documents(loaded.rows))).compiled;
      } catch (error) {
        if (!isSpurError(error) || error.code !== 'GRAMMAR_INVALID') throw error;
        return failedParse('GRAMMAR_INVALID', error.message);
      }
      const validateFields = createFieldValidator({ codeLists: codeListLookup(loaded.codeLists) });
      const options = { registry: createCodecRegistry(), validateFields };
      // SPEC-Q-245: a grammar whose structure starts at its document start (UNH, ST) describes
      // one document, and the sample is split into documents; one whose structure holds the
      // envelope too (the X12 sample pack) is parsed whole, as one document.
      const start = grammar.grammar.envelope?.documentStart;
      const parsed =
        start === undefined || firstRecord(grammar.grammar.structure) === start
          ? parseDocuments(bytes, grammar, options)
          : (({ tree, issues }) => ({ trees: [tree], issues }))(
              parseDocument(bytes, grammar, options),
            );
      // SPEC-Q-245: as in the test bench (Q-242), a code list the tenant does not have is not
      // checked; the grammar names lists (`edifact_1001`) a tenant rarely loads.
      const issues = parsed.issues.filter((i) => i.kind !== 'codeList.missing').map(issueShape);
      return {
        ok: !issues.some((i) => i.severity === 'error'),
        documents: parsed.trees.length,
        tree: parsed.trees[0] ?? null,
        issues,
      };
    },
  };
}

/** The id of the first record a structure can start with. */
function firstRecord(nodes: readonly StructureNode[] | undefined): string | undefined {
  const node = nodes?.[0];
  if (node === undefined) return undefined;
  return node.record ?? firstRecord(node.children);
}

function failedParse(code: string, message: string): ParseResultShape {
  return {
    ok: false,
    documents: 0,
    tree: null,
    issues: [
      {
        code,
        severity: 'error',
        message,
        recordId: null,
        path: null,
        fieldAddr: null,
        line: null,
        byteOffset: null,
      },
    ],
  };
}
