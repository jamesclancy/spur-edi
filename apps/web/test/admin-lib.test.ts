import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_CSV_HEADER,
  type AuditRow,
  auditCsv,
  auditFilterFrom,
  auditJson,
  collectAuditEvents,
  entityTypeLabel,
  exportScope,
  fromLocalInput,
  groupChanges,
  isStaleDiff,
  jsonDiff,
  roleLabel,
  stableJson,
  toLocalInput,
} from '../src/lib/admin';
import { bundleDownload } from '../src/lib/bundle-download';
import { GraphQLRequestError } from '../src/lib/graphql';
import { visibleScreens } from '../src/lib/nav';

const ID = '5b1f1b1e-0000-4000-8000-000000000001';
const ACTOR = '5b1f1b1e-0000-4000-8000-0000000000a1';

const event = (n: number, extra: Partial<AuditRow> = {}): AuditRow => ({
  id: `e${n}`,
  action: 'upsertPartner',
  entityType: 'partner',
  entityId: ID,
  before: null,
  after: { code: `P${n}` },
  at: `2026-12-2${n}T10:00:00.000Z`,
  actor: { id: ACTOR, email: 'ada@acme.example', name: 'Ada' },
  ...extra,
});

describe('REQ-WEB-005 audit filters in the URL', () => {
  it('REQ-WEB-005 AC5 reads every audit filter from the URL', () => {
    const params = new URLSearchParams({
      entityType: 'partner',
      entityId: ID,
      actorId: ACTOR,
      action: 'upsertPartner',
      from: '2026-12-20T00:00:00Z',
      to: '2026-12-21T00:00:00+01:00',
    });
    expect(auditFilterFrom(params)).toEqual({
      entityType: 'partner',
      entityId: ID,
      actorId: ACTOR,
      action: 'upsertPartner',
      from: '2026-12-20T00:00:00.000Z',
      to: '2026-12-20T23:00:00.000Z',
    });
  });

  it('REQ-WEB-005 AC5 invalid filter values drop instead of failing the page', () => {
    const params = new URLSearchParams({
      entityType: '   ',
      entityId: 'not-a-uuid',
      actorId: '42',
      from: 'yesterday',
      to: '2026-12-21T00:00:00Z',
    });
    expect(auditFilterFrom(params)).toEqual({ to: '2026-12-21T00:00:00.000Z' });
    expect(auditFilterFrom(new URLSearchParams())).toEqual({});
  });

  it('REQ-WEB-005 AC5 a from after to keeps the lower bound only', () => {
    const params = new URLSearchParams({
      from: '2026-12-22T00:00:00Z',
      to: '2026-12-21T00:00:00Z',
    });
    expect(auditFilterFrom(params)).toEqual({ from: '2026-12-22T00:00:00.000Z' });
  });

  it('REQ-WEB-008 AC5 time filters round-trip through datetime-local in the user zone', () => {
    // TZ is America/New_York in vitest.config.ts.
    expect(toLocalInput('2026-12-21T15:30:00.000Z')).toBe('2026-12-21T10:30');
    expect(fromLocalInput('2026-12-21T10:30')).toBe('2026-12-21T15:30:00.000Z');
    expect(toLocalInput(null)).toBe('');
    expect(toLocalInput('nonsense')).toBe('');
    expect(fromLocalInput('')).toBe('');
    expect(fromLocalInput('nonsense')).toBe('');
  });
});

describe('REQ-SEC-008 audit export', () => {
  it('REQ-SEC-008 AC5 export reads every page of the filtered events', async () => {
    const fetchPage = vi.fn(async (after: string | null) =>
      after === null
        ? { rows: [event(1), event(2)], pageInfo: { hasNextPage: true, endCursor: 'c2' } }
        : { rows: [event(3)], pageInfo: { hasNextPage: false, endCursor: 'c3' } },
    );
    const rows = await collectAuditEvents(fetchPage);
    expect(rows.map((r) => r.id)).toEqual(['e1', 'e2', 'e3']);
    expect(fetchPage.mock.calls).toEqual([[null], ['c2']]);
  });

  it('REQ-SEC-008 AC5 export refuses to cut a too-long log short', async () => {
    const fetchPage = async () => ({
      rows: [event(1)],
      pageInfo: { hasNextPage: true, endCursor: 'again' },
    });
    await expect(collectAuditEvents(fetchPage, 3)).rejects.toThrow(/narrow the filters/);
  });

  it('REQ-SEC-008 AC5 a page with no end cursor ends the export', async () => {
    const rows = await collectAuditEvents(async () => ({
      rows: [event(1)],
      pageInfo: { hasNextPage: true, endCursor: null },
    }));
    expect(rows).toHaveLength(1);
  });

  it('REQ-SEC-008 AC5 CSV has one quoted row per event with before and after as JSON', () => {
    const csv = auditCsv([
      event(1, { before: { name: 'A, "quoted"' }, after: null }),
      event(2, { actor: null, entityId: null }),
    ]);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(AUDIT_CSV_HEADER.join(','));
    expect(lines[1]).toBe(
      `e1,2026-12-21T10:00:00.000Z,${ACTOR},ada@acme.example,upsertPartner,partner,${ID},"{""name"":""A, \\""quoted\\""""}",`,
    );
    expect(lines[2]).toBe(
      'e2,2026-12-22T10:00:00.000Z,,,upsertPartner,partner,,,"{""code"":""P2""}"',
    );
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe('');
  });

  it('REQ-SEC-008 AC5 JSON export is exactly the events given', () => {
    const rows = [event(1), event(2)];
    expect(JSON.parse(auditJson(rows))).toEqual(rows);
  });
});

describe('REQ-API-009 config bundle logic', () => {
  it('REQ-API-009 AC3 export scope is all, or only the chosen non-empty lists', () => {
    expect(exportScope(true, { partnerIds: ['p1'] })).toEqual({ all: true });
    expect(
      exportScope(false, { partnerIds: ['p1', 'p1'], routeIds: [], mappingIds: ['m1'] }),
    ).toEqual({ partnerIds: ['p1'], mappingIds: ['m1'] });
    expect(exportScope(false, {})).toBeNull();
  });

  it('REQ-API-009 AC4 changes group by entity type with create, update and delete counts', () => {
    const groups = groupChanges([
      { entityType: 'route', code: 'R1', action: 'UPDATE', before: { a: 1 }, after: { a: 2 } },
      { entityType: 'partner', code: 'P1', action: 'CREATE', after: { code: 'P1' } },
      { entityType: 'partner', code: 'P2', action: 'DELETE', before: { code: 'P2' } },
      { entityType: 'partner', code: 'P3', action: 'CREATE', after: { code: 'P3' } },
    ]);
    expect(groups.map((g) => [g.entityType, g.counts, g.changes.map((c) => c.code)])).toEqual([
      ['partner', { CREATE: 2, UPDATE: 0, DELETE: 1 }, ['P1', 'P2', 'P3']],
      ['route', { CREATE: 0, UPDATE: 1, DELETE: 0 }, ['R1']],
    ]);
    expect(groupChanges([])).toEqual([]);
    expect(entityTypeLabel('partner_group')).toBe('Partner group');
    expect(entityTypeLabel('code-list')).toBe('Code list');
  });

  it('REQ-API-009 AC4 only a CONFLICT on expectedDiffHash is a stale preview', () => {
    expect(isStaleDiff({ field: ['expectedDiffHash'], code: 'CONFLICT' })).toBe(true);
    expect(isStaleDiff({ field: ['uploadKey'], code: 'CONFLICT' })).toBe(false);
    expect(isStaleDiff({ field: ['expectedDiffHash'], code: 'CONFIG_INVALID' })).toBe(false);
    expect(isStaleDiff({ field: null, code: 'CONFLICT' })).toBe(false);
  });

  it('REQ-API-009 AC4 before and after diff by content, not key order', () => {
    expect(stableJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(
      '{\n  "a": [\n    {\n      "c": 2,\n      "d": 1\n    }\n  ],\n  "b": 1\n}',
    );
    expect(stableJson(null)).toBe('');
    expect(jsonDiff({ b: 1, a: 1 }, { a: 1, b: 1 }).every((l) => l.op === ' ')).toBe(true);
    const created = jsonDiff(null, { code: 'X' });
    expect(created.every((l) => l.op === '+')).toBe(true);
    const changed = jsonDiff({ name: 'A' }, { name: 'B' });
    expect(changed.filter((l) => l.op !== ' ').map((l) => `${l.op}${l.text.trim()}`)).toEqual([
      '-"name": "A"',
      '+"name": "B"',
    ]);
  });

  it('REQ-WEB-004 role labels read as words', () => {
    expect(roleLabel('DEVELOPER')).toBe('Developer');
  });
});

describe('REQ-API-005 bundle download link', () => {
  const BUNDLE = '5b1f1b1e-0000-4000-8000-0000000000b1';
  const url = 'https://payloads.test/bundles/b1.zip?sig=1';

  it('REQ-API-005 AC3 the link redirects to the freshly presigned URL', async () => {
    const load = vi.fn(async () => ({ configBundles: [{ id: BUNDLE, downloadUrl: url }] }));
    const res = await bundleDownload(BUNDLE, load);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(url);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(load).toHaveBeenCalledOnce();
  });

  it('REQ-API-005 AC3 an unknown or malformed id is 404 without presigning for a bad id', async () => {
    const load = vi.fn(async () => ({ configBundles: [{ id: BUNDLE, downloadUrl: url }] }));
    expect((await bundleDownload('../etc', load)).status).toBe(404);
    expect(load).not.toHaveBeenCalled();
    expect((await bundleDownload('5b1f1b1e-0000-4000-8000-0000000000b2', load)).status).toBe(404);
    const bad = async () => ({
      configBundles: [{ id: BUNDLE, downloadUrl: 'javascript:alert(1)' }],
    });
    expect((await bundleDownload(BUNDLE, bad)).status).toBe(404);
  });

  it('REQ-WEB-004 AC6 a refused read is 403 and a failed one 502', async () => {
    const refuse = async () => {
      throw new GraphQLRequestError([{ message: 'no', extensions: { code: 'FORBIDDEN' } }], 200);
    };
    const fail = async () => {
      throw new GraphQLRequestError([{ message: 'down' }], 502);
    };
    expect((await bundleDownload(BUNDLE, refuse)).status).toBe(403);
    expect((await bundleDownload(BUNDLE, fail)).status).toBe(502);
    const other = async () => {
      throw new Error('NEXT_REDIRECT');
    };
    await expect(bundleDownload(BUNDLE, other)).rejects.toThrow('NEXT_REDIRECT');
  });
});

describe('REQ-WEB-004 admin navigation', () => {
  it.each(['DEVELOPER', 'OPERATOR', 'VIEWER'] as const)(
    'REQ-WEB-004 AC6 a %s sees no admin navigation',
    (role) => {
      expect(visibleScreens(role).filter((s) => s.group === 'Admin')).toEqual([]);
    },
  );

  it('REQ-WEB-004 AC6 WP-814 AC2 WP-810 an admin sees the seven admin screens (CR-042, CR-092, CR-091)', () => {
    expect(
      visibleScreens('ADMIN')
        .filter((s) => s.group === 'Admin')
        .map((s) => s.path),
    ).toEqual([
      'admin/users',
      'admin/api-keys',
      'admin/bundles',
      'admin/audit',
      'admin/alert-rules',
      'admin/webhooks',
      'admin/sign-in',
    ]);
  });
});
