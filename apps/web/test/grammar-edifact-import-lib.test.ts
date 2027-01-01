import { grammarSource, loadGrammar, validateGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { readDirectory } from '../src/lib/grammars/edifact/read';
import {
  checksumNotice,
  choicesAfter,
  draftFromBuilt,
  existingGrammar,
  ignoredLabel,
  roleLabel,
  searchMessages,
  serviceNotice,
} from '../src/lib/grammars/edifact-import';
import { archiveOf, file, fixtureMembers, nested, zip } from './edifact-zip-helpers';

// WP-918 library: the draft an EDIFACT directory import saves, and the texts of its dialog. Every
// directory is built in the test from the shared parser's invented fixture texts (Q-1095, AC6).

async function built(messageType: string) {
  const { session } = await readDirectory([
    file('tr.zip', zip(nested(fixtureMembers('D96A'), archiveOf))),
  ]);
  if (!session) throw new Error('the invented directory was not read');
  return session.build(messageType);
}

describe('WP-918 EDIFACT import library', () => {
  it('WP-918 AC1 REQ-GRM-011 the draft body validates and loads; its code lists are parsed', async () => {
    const draft = draftFromBuilt(await built('ZZMINI_D96A'));
    expect(draft.messageType).toBe('ZZMINI_D96A');
    expect(() => validateGrammar(draft.body)).not.toThrow();
    const source = grammarSource([draft.body as unknown as Parameters<typeof grammarSource>[0][0]]);
    expect(() => loadGrammar('edifact/ZZMINI_D96A@1', source)).not.toThrow();
    expect(draft.codeLists.map((l) => l.code)).toEqual([
      'edifact_0051',
      'edifact_0065',
      'edifact_9001',
      'edifact_9004',
    ]);
    expect(draft.codeLists[0]).toMatchObject({ columns: ['meaning'], entries: { UN: {} } });
  });

  it('WP-918 a built message whose files are not a grammar and code lists is refused', () => {
    expect(() =>
      draftFromBuilt({ messageType: 'ZZMINI_D96A', grammar: '[1]', codeLists: {} }),
    ).toThrow(/grammar/);
    expect(() =>
      draftFromBuilt({
        messageType: 'ZZMINI_D96A',
        grammar: '{"grammar":1,"messageType":"ZZMINI_D96A"}',
        codeLists: { 'codes/x.json': '{"code":1}' },
      }),
    ).toThrow(/code list/);
    expect(() =>
      draftFromBuilt({ messageType: 'ZZMINI_D96A', grammar: 'not json', codeLists: {} }),
    ).toThrow(/grammar/);
  });

  it('WP-918 AC3 the message search matches the type, the grammar name and the title', () => {
    const entries = [
      { messageType: 'ZZMINI_D96A', type: 'ZZMINI', name: 'Invented small message' },
      { messageType: 'ZZTEST_D96A', type: 'ZZTEST', name: 'Invented test message' },
    ];
    expect(searchMessages(entries, '')).toEqual(entries);
    expect(searchMessages(entries, '  zzmini ')).toEqual([entries[0]]);
    expect(searchMessages(entries, 'TEST MESS')).toEqual([entries[1]]);
    expect(searchMessages(entries, 'nothing')).toEqual([]);
  });

  it('WP-918 deliverable 2 checksums are a notice, never a refusal', () => {
    expect(checksumNotice({ known: false, files: [] })).toMatch(/no published checksums/);
    expect(
      checksumNotice({
        known: true,
        files: [{ name: 'A.ZIP', sha256: 'a', status: 'matches' }],
      }),
    ).toBeNull();
    const notice = checksumNotice({
      known: true,
      files: [
        { name: 'A.ZIP', sha256: 'a', status: 'differs', expected: 'b' },
        { name: 'B.ZIP', sha256: 'c', status: 'differs', expected: 'd' },
        { name: 'C.ZIP', sha256: 'e', status: 'unknown' },
      ],
    });
    expect(notice).toMatch(/A\.ZIP, B\.ZIP/);
    expect(notice).toMatch(/still be imported/);
  });

  it('WP-918 Q-1138 ignored entries and borrowed service files are named', () => {
    expect(
      ignoredLabel({ name: 'PKUNZIP.EXE', source: 'd.zip > PKUNZIP.EXE', reason: 'program' }),
    ).toBe('d.zip > PKUNZIP.EXE: a program, not opened');
    expect(ignoredLabel({ name: 'X', source: 'X', reason: 'interactive' })).toMatch(/interactive/);
    expect(ignoredLabel({ name: 'X', source: 'X', reason: 'other-release' })).toMatch(/release/);
    expect(ignoredLabel({ name: 'X', source: 'X', reason: 'unsafe-name' })).toMatch(/unsafe/);
    const own = { name: 'A', source: 'a', release: '96A', own: true };
    expect(serviceNotice({ syntaxRules: own, serviceCodes: own })).toBeNull();
    expect(
      serviceNotice({
        syntaxRules: { ...own, source: 'svc.zip > D422_D.96A', release: 'D.96A', own: false },
        serviceCodes: own,
      }),
    ).toBe('Syntax rules come from svc.zip > D422_D.96A (D.96A).');
  });

  it('WP-918 AC3b discovery roles are named in words', () => {
    expect(roleLabel('syntaxRules')).toBe('syntax rules');
    expect(roleLabel('serviceCodes')).toBe('service code list');
    expect(roleLabel('other')).toBe('other');
  });

  it('WP-918 AC3b a choice is added to the earlier ones', () => {
    const candidate = { name: 'TRSD.96A', source: 'more.zip > TRSD.96A', release: 'D.96A' };
    expect(choicesAfter(undefined, 'release', candidate)).toEqual({ release: 'D.96A' });
    expect(choicesAfter({ release: 'D.96A' }, 'segments', candidate)).toEqual({
      release: 'D.96A',
      members: { segments: 'more.zip > TRSD.96A' },
    });
  });

  it('WP-918 Q-1208 an archived tenant grammar does not block the import; an active one does', () => {
    const archived = {
      id: 'a',
      editype: 'EDIFACT',
      messageType: 'ZZMINI_D96A',
      version: 3,
      shared: false,
      archivedAt: '2026-12-01T10:00:00.000Z',
    };
    expect(existingGrammar([archived], 'ZZMINI_D96A')).toBeUndefined();
    const active = { ...archived, id: 'b', version: 1, archivedAt: null };
    expect(existingGrammar([archived, active], 'ZZMINI_D96A')).toBe(active);
  });

  it('WP-918 a built grammar of another message type than the one chosen is refused', () => {
    expect(() =>
      draftFromBuilt({
        messageType: 'ZZMINI_D96A',
        grammar: '{"grammar":1,"messageType":"ZZTEST_D96A"}',
        codeLists: {},
      }),
    ).toThrow(/ZZTEST_D96A/);
  });

  it('WP-918 deliverable 4 a tenant grammar of the message type is found; shared packs are not', () => {
    const list = [
      { id: '1', editype: 'EDIFACT', messageType: 'ZZMINI_D96A', version: 1, shared: true },
      { id: '2', editype: 'X12', messageType: 'ZZMINI_D96A', version: 1, shared: false },
      { id: '3', editype: 'EDIFACT', messageType: 'ZZMINI_D96AX', version: 1, shared: false },
    ];
    expect(existingGrammar(list, 'ZZMINI_D96A')).toBeUndefined();
    const own = {
      id: '4',
      editype: 'EDIFACT',
      messageType: 'ZZMINI_D96A',
      version: 2,
      shared: false,
    };
    expect(existingGrammar([...list, own], 'ZZMINI_D96A')).toBe(own);
  });
});
