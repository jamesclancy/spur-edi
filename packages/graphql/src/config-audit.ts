import { createHash } from 'node:crypto';
import type { AuditEntry } from './audit.ts';
import type {
  CodeListEntryRec,
  CodeListRec,
  GrammarRec,
  MappingRec,
  MappingTestCaseRec,
  MappingVersionRec,
} from './records.ts';

// Audit entries of the grammar and code list mutations (REQ-API-008), shared by the mock and
// Postgres sources so both record the same images.

/** The audit entry of a partner, group, profile, channel, route or rule change: whole records. */
export function recordChangeAudit<T extends { id: string }>(
  action: string,
  entityType:
    | 'partner'
    | 'partner_group'
    | 'envelope_profile'
    | 'channel'
    | 'route'
    | 'translation_rule',
  before: T | null,
  after: T | null,
): AuditEntry {
  const image = (record: T | null) => {
    if (record === null) return null;
    const { id: _, ...fields } = record;
    return fields;
  };
  return {
    action,
    entityType,
    entityId: ((after ?? before) as T).id,
    before: image(before),
    after: image(after),
  };
}

/** `setChannelSecret` records that a secret was set, never a value (REQ-SEC-003). */
export function channelSecretAudit(
  channelId: string,
  before: string | null,
  after: string,
): AuditEntry {
  return {
    action: 'setChannelSecret',
    entityType: 'channel',
    entityId: channelId,
    before: { secretRef: before },
    after: { secretRef: after },
  };
}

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

/**
 * What an audit image or an import preview holds of a mapping source instead of its text
 * (Q-749): the lower-case hex SHA-256 of its UTF-8 bytes and their number. The source itself
 * stays in the immutable mapping version (REQ-API-008, REQ-CON-008).
 */
// Q-749
export function sourceDigest(source: string): { sourceSha256: string; sourceBytes: number } {
  return {
    sourceSha256: createHash('sha256').update(source, 'utf8').digest('hex'),
    sourceBytes: Buffer.byteLength(source, 'utf8'),
  };
}

/** A mapping's audit image: its fields, and the version a change wrote with its source digest. */
export function mappingImage(
  mapping: Pick<
    MappingRec,
    'code' | 'name' | 'fromEditype' | 'fromMessageType' | 'toEditype' | 'toMessageType'
  > & { currentVersionId: string | null },
  version: MappingVersionRec | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    code: mapping.code,
    name: mapping.name,
    fromEditype: mapping.fromEditype,
    fromMessageType: mapping.fromMessageType,
    toEditype: mapping.toEditype,
    toMessageType: mapping.toMessageType,
    currentVersionId: mapping.currentVersionId,
    ...(version === null
      ? {}
      : {
          version: {
            id: version.id,
            version: version.version,
            status: version.status,
            sourceHash: version.sourceHash,
            sdkVersion: version.sdkVersion,
            notes: version.notes,
            // Q-749: the source as its digest and length, never its text.
            ...sourceDigest(version.source),
          },
        }),
    ...extra,
  };
}

export function mappingAudit(
  action: 'saveMappingDraft' | 'publishMapping',
  mappingId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
): AuditEntry {
  return { action, entityType: 'mapping', entityId: mappingId, before, after };
}

/** A test case's audit image: its fields and file keys, never the file content. */
const testCaseImage = (c: MappingTestCaseRec, mappingId: string): Record<string, unknown> => ({
  mappingId,
  name: c.name,
  ctxFixture: c.ctxFixture,
  inputKey: c.inputKey ?? null,
  expectedKey: c.expectedKey ?? null,
});

export function mappingTestCaseAudit(
  mappingId: string,
  before: MappingTestCaseRec | null,
  after: MappingTestCaseRec,
): AuditEntry {
  return {
    action: 'upsertMappingTestCase',
    entityType: 'mapping_test_case',
    entityId: after.id,
    before: before === null ? null : testCaseImage(before, mappingId),
    after: testCaseImage(after, mappingId),
  };
}
