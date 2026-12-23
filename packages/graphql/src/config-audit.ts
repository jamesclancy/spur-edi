import type { AuditEntry } from './audit.ts';
import type { CodeListEntryRec, CodeListRec, GrammarRec } from './records.ts';

// Audit entries of the grammar and code list mutations (REQ-API-008), shared by the mock and
// Postgres sources so both record the same images.

/** A grammar's audit image: the whole row, body included. */
const grammarImage = (g: GrammarRec): Record<string, unknown> => ({
  editype: g.editype,
  messageType: g.messageType,
  version: g.version,
  status: g.status,
  extendsId: g.extendsId,
  checksum: g.checksum,
  body: g.body,
});

export function grammarAudit(
  action: 'saveGrammarDraft' | 'publishGrammar',
  before: GrammarRec | null,
  after: GrammarRec,
): AuditEntry {
  return {
    action,
    entityType: 'grammar',
    entityId: after.id,
    before: before === null ? null : grammarImage(before),
    after: grammarImage(after),
  };
}

/** A code list's audit image; entries only where the change wrote them inline. */
export function codeListImage(
  list: CodeListRec,
  entries: readonly CodeListEntryRec[] | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    code: list.code,
    name: list.name,
    columns: [...list.columns],
    ...(entries === null
      ? {}
      : { entries: entries.map((e) => ({ key: e.key, values: e.values })) }),
    ...extra,
  };
}

/**
 * `upsertCodeList` keeps the entries in both images, so the audit log is the list's change
 * history (REQ-CL-001).
 */
export function codeListUpsertAudit(
  before: { list: CodeListRec; entries: readonly CodeListEntryRec[] } | null,
  after: { list: CodeListRec; entries: readonly CodeListEntryRec[] },
): AuditEntry {
  return {
    action: 'upsertCodeList',
    entityType: 'code_list',
    entityId: after.list.id,
    before: before === null ? null : codeListImage(before.list, before.entries),
    after: codeListImage(after.list, after.entries),
  };
}

/**
 * `importCodeListCsv` records the mode, the staged key and the entry counts, not the rows: a CSV
 * may hold far more rows than an audit row should (SPEC-Q-245).
 */
export function codeListImportAudit(
  list: CodeListRec,
  mode: 'merge' | 'replace',
  uploadKey: string,
  counts: { before: number; after: number; rows: number },
): AuditEntry {
  return {
    action: 'importCodeListCsv',
    entityType: 'code_list',
    entityId: list.id,
    before: codeListImage(list, null, { entryCount: counts.before }),
    after: codeListImage(list, null, {
      entryCount: counts.after,
      mode,
      uploadKey,
      rows: counts.rows,
    }),
  };
}
