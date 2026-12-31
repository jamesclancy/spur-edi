import { readdirSync, readFileSync } from 'node:fs';
import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  compareChecksums,
  type DirectoryMember,
  type DiscoveryChoices,
  discoverDirectory,
  generateDirectory,
  isDirectoryMemberName,
  isInteractiveName,
  parseReleaseId,
  releaseMetadata,
  serviceSegmentsText,
} from '../src/index.ts';
import { encodeCp437, fixtureMembers, release99Z, withSources } from './helpers.ts';

// WP-920: discovery finds the release and the member for every role from the members' own
// names and the message files' identification blocks, with no release table. Every directory
// text is invented (test/fixtures, or those texts under invented names); none is a UNECE file.

const D96A_SENTENCE =
  'UNH, UNT and UNS from PART4_D.ZIP D422 (ISO 9735 annex B); syntax version 3 per Amendment 1 (D4232A)';

/** The D.01B fixture as a reader passes it from d01b.zip, plus the two D.96A service files. */
const ARCHIVE_OF: Record<string, string> = {
  'EDSD.01B': 'd01b.zip > EDSD.ZIP',
  'EDCD.01B': 'd01b.zip > EDCD.ZIP',
  'EDED.01B': 'd01b.zip > EDED.ZIP',
  'UNCL.01B': 'd01b.zip > UNCL.ZIP',
  'ZZORDR_D.01B': 'd01b.zip > EDMD.ZIP',
  'D422_D.96A': 'PART4_D.ZIP',
  'UNSL.96A': 'UNSL.ZIP',
};
const d01b = (edit?: (member: string, text: string) => string): DirectoryMember[] =>
  withSources(fixtureMembers('D01B', edit), (m) => `${ARCHIVE_OF[m]} > ${m}`);

const caught = (run: () => unknown): SpurError => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SpurError);
    return error as SpurError;
  }
  throw new Error('expected a refusal');
};

const text = (member: string, body = `Invented ${member} text.\n`): DirectoryMember => ({
  name: member,
  content: encodeCp437(body),
  source: `extra.zip > ${member}`,
});

describe('WP-920 AC1 discovery reads both naming styles and an unknown release', () => {
  it('WP-920 AC1 REQ-GRM-011 the TR.. fixture is found with no release argument', () => {
    const discovery = discoverDirectory(fixtureMembers('D96A'));
    expect(discovery.release).toEqual({ id: 'D96A', version: 'D', release: '96A' });
    expect(discovery.members.segments.name).toBe('TRSD.96A');
    expect(discovery.members.composites.name).toBe('TRCD.96A');
    expect(discovery.members.elements.name).toBe('TRED.96A');
    expect(discovery.members.messageDirectory).toBeUndefined();
    expect(discovery.messages.map((m) => m.type)).toEqual(['ZZMINI', 'ZZTEST']);
    expect(discovery.codes.map((c) => c.name)).toEqual(['UNCL-1.96A']);
    expect(discovery.service).toEqual({
      syntaxRules: { name: 'D422_D.96A', source: 'D422_D.96A', release: 'D.96A', own: true },
      serviceCodes: { name: 'UNSL.96A', source: 'UNSL.96A', release: '96A', own: true },
    });
    // Q-1144: a known release's own service members keep its sentence.
    expect(serviceSegmentsText(discovery)).toBe(D96A_SENTENCE);
    expect(generateDirectory(fixtureMembers('D96A')).messages).toEqual([
      'ZZMINI_D96A',
      'ZZTEST_D96A',
    ]);
  });

  it('WP-920 AC1 Q-1117 the ED.. fixture from nested archives is found, with its sources', () => {
    const discovery = discoverDirectory(d01b());
    expect(discovery.release.id).toBe('D01B');
    expect(discovery.members.segments).toMatchObject({
      name: 'EDSD.01B',
      source: 'd01b.zip > EDSD.ZIP > EDSD.01B',
    });
    expect(discovery.messages.map((m) => [m.name, m.source])).toEqual([
      ['ZZORDR_D.01B', 'd01b.zip > EDMD.ZIP > ZZORDR_D.01B'],
    ]);
    expect(discovery.service.syntaxRules).toEqual({
      name: 'D422_D.96A',
      source: 'PART4_D.ZIP > D422_D.96A',
      release: 'D.96A',
      own: false,
    });
    expect(serviceSegmentsText(discovery)).toBe(
      'UNH, UNT and UNS from D422_D.96A (PART4_D.ZIP); service codes from UNSL.96A (UNSL.ZIP)',
    );
  });

  it('WP-920 AC1 REQ-GRM-011 an invented release D.99Z that no table knows is found and generated', () => {
    const pack = generateDirectory(release99Z());
    expect(pack.discovery.release).toEqual({ id: 'D99Z', version: 'D', release: '99Z' });
    expect(pack.discovery.members.segments.name).toBe('EDSD.99Z');
    expect(pack.messages).toEqual(['ZZMINI_D99Z', 'ZZTEST_D99Z']);
    const doc = JSON.parse(pack.files.get('ZZTEST_D99Z.json') as string) as { title: string };
    expect(doc.title).toBe('Invented test message (UN/EDIFACT ZZTEST, D.99Z)');
    // No known sentence for D.99Z: it is generated from what was found.
    expect(serviceSegmentsText(pack.discovery)).toBe(
      'UNH, UNT and UNS from D422_D.99Z; service codes from UNSL.99Z',
    );
    expect(releaseMetadata('D99Z')).toEqual({
      id: 'D99Z',
      version: 'D',
      release: '99Z',
      label: 'UN/EDIFACT D.99Z directory',
      page: 'https://service.unece.org/trade/untdid/d99z/',
      downloads: [],
      known: false,
    });
  });

  it('WP-920 the same name with the same bytes counts once', () => {
    const twice = [...d01b(), ...d01b().map((m) => ({ ...m, source: `copy > ${m.name}` }))];
    const discovery = discoverDirectory(twice);
    expect(discovery.members.segments.source).toBe('d01b.zip > EDSD.ZIP > EDSD.01B');
    expect(discovery.messages).toHaveLength(1);
    // The same decoded text twice counts once as well.
    const asText = { name: 'TRMD.01B', content: 'index' };
    const index = discoverDirectory([...d01b(), asText, { ...asText, source: 'b' }]);
    expect(index.members.messageDirectory?.source).toBe('TRMD.01B');
  });
});

type Case = {
  role: string;
  code: 'NOT_FOUND' | 'CONFLICT';
  members: () => DirectoryMember[];
  details: Record<string, unknown>;
  choices?: DiscoveryChoices;
};

const without = (name: string) => () => d01b().filter((m) => m.name !== name);
const plusOther = (name: string, body?: string) => () => [...d01b(), text(name, body)];
const candidate = (name: string, source: string, release: string) => ({ name, source, release });
const own = (name: string) => candidate(name, `${ARCHIVE_OF[name]} > ${name}`, '01B');

const extra = (name: string, release: string) => candidate(name, `extra.zip > ${name}`, release);
const ambiguous = (candidates: object[], missing: string) => ({
  reason: 'ambiguous',
  candidates,
  missing,
});
const missing = (pattern: string, more: object = {}) => ({
  reason: 'missing',
  candidates: [],
  missing: pattern,
  ...more,
});
const HINT = { hint: "D.01B: add D.96A's PART4_D.ZIP and UNSL.ZIP" };

/** The three directories: no candidate, and a second one in the other naming style. */
const DIRECTORY_CASES: Case[] = (
  [
    ['segments', 'SD'],
    ['composites', 'CD'],
    ['elements', 'ED'],
  ] as const
).flatMap(([role, kind]): Case[] => [
  {
    role,
    code: 'NOT_FOUND',
    members: without(`ED${kind}.01B`),
    details: missing(`TR${kind}.01B or ED${kind}.01B`),
  },
  {
    role,
    code: 'CONFLICT',
    members: plusOther(`TR${kind}.01B`),
    details: ambiguous([own(`ED${kind}.01B`), extra(`TR${kind}.01B`, '01B')], `members.${role}`),
  },
]);

const ROLE_CASES: Case[] = [
  ...DIRECTORY_CASES,
  {
    role: 'messageDirectory',
    code: 'CONFLICT',
    members: () => [...d01b(), text('EDMD.01B', 'one\n'), text('TRMD.01B', 'two\n')],
    details: ambiguous(
      [extra('EDMD.01B', '01B'), extra('TRMD.01B', '01B')],
      'members.messageDirectory',
    ),
  },
  {
    role: 'syntaxRules',
    code: 'NOT_FOUND',
    members: without('D422_D.96A'),
    details: missing('D422_<version>.<release>', {
      archives: ['PART4_D.ZIP', 'PART4.ZIP'],
      ...HINT,
    }),
  },
  {
    role: 'syntaxRules',
    code: 'CONFLICT',
    // Two of the detected release; the D.96A one is not a candidate while those exist.
    members: () => [
      ...d01b(),
      text('D422_D.01B', 'one\n'),
      { ...text('D422_D.01B', 'two\n'), source: 'more.zip > D422_D.01B' },
    ],
    details: ambiguous(
      [extra('D422_D.01B', 'D.01B'), candidate('D422_D.01B', 'more.zip > D422_D.01B', 'D.01B')],
      'members.syntaxRules',
    ),
  },
  {
    role: 'serviceCodes',
    code: 'NOT_FOUND',
    members: without('UNSL.96A'),
    details: missing('UNSL.<release>', { archives: ['UNSL.ZIP'], ...HINT }),
  },
  {
    role: 'serviceCodes',
    code: 'CONFLICT',
    members: () => [...d01b(), text('UNSL.93A')],
    details: ambiguous(
      [candidate('UNSL.96A', 'UNSL.ZIP > UNSL.96A', '96A'), extra('UNSL.93A', '93A')],
      'members.serviceCodes',
    ),
  },
  {
    role: 'messages',
    code: 'NOT_FOUND',
    members: without('ZZORDR_D.01B'),
    details: missing('<TYPE>_<version>.<release>'),
  },
  {
    role: 'messages',
    code: 'CONFLICT',
    members: () => {
      const members = d01b();
      const order = members.find((m) => m.name === 'ZZORDR_D.01B') as DirectoryMember;
      return [...members, { ...order, content: 'different text', source: 'b' }];
    },
    details: ambiguous(
      [
        candidate('ZZORDR_D.01B', 'd01b.zip > EDMD.ZIP > ZZORDR_D.01B', 'D.01B'),
        candidate('ZZORDR_D.01B', 'b', 'D.01B'),
      ],
      'one member per message file',
    ),
  },
  {
    role: 'codes',
    code: 'NOT_FOUND',
    members: without('UNCL.01B'),
    details: missing('UNCL.01B or UNCL-<n>.01B'),
  },
  {
    role: 'codes',
    code: 'CONFLICT',
    members: plusOther('UNCL.01B'),
    details: ambiguous(
      [own('UNCL.01B'), extra('UNCL.01B', '01B')],
      'one member per code list file',
    ),
  },
];

describe('WP-920 AC2 a role with no candidate or several is refused with a typed error', () => {
  it('WP-920 AC2 the unchanged fixture is accepted (the baseline of every case below)', () => {
    expect(discoverDirectory(d01b()).release.id).toBe('D01B');
  });

  for (const c of ROLE_CASES) {
    const kind = c.code === 'NOT_FOUND' ? 'no candidate' : 'two candidates';
    it(`WP-920 AC2 ${c.role} with ${kind} throws ${c.code} with the role, candidates and what is missing`, () => {
      const error = caught(() => discoverDirectory(c.members(), c.choices));
      expect(error.code).toBe(c.code);
      const release = c.role === 'messages' && c.code === 'NOT_FOUND' ? {} : { release: 'D01B' };
      // Both service roles missing is one refusal; one missing names only that role.
      expect(error.details).toEqual({ role: c.role, roles: [c.role], ...release, ...c.details });
      expect(error.message).toMatch(c.code === 'NOT_FOUND' ? /has no / : /candidates for /);
    });
  }

  it('WP-920 AC2 a choice settles an ambiguous role; a choice matching nothing is refused', () => {
    const members = [...d01b(), text('TRSD.01B')];
    const chosen = discoverDirectory(members, { members: { segments: 'extra.zip > TRSD.01B' } });
    expect(chosen.members.segments.source).toBe('extra.zip > TRSD.01B');
    const byName = discoverDirectory(members, { members: { segments: 'edsd.01b' } });
    expect(byName.members.segments.name).toBe('EDSD.01B');
    const error = caught(() => discoverDirectory(members, { members: { segments: 'NOPE.01B' } }));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.details).toMatchObject({
      role: 'segments',
      reason: 'choice-not-found',
      missing: 'NOPE.01B',
    });
    expect(error.message).toContain('the chosen segment directory NOPE.01B is not among');
  });
});

describe('WP-920 AC3 the release comes from the message files and must agree everywhere', () => {
  // A whole D.96A pick next to the D.01B one: the service files come once, from d96a.zip.
  const both = (): DirectoryMember[] => [
    ...d01b().filter((m) => m.name !== 'D422_D.96A' && m.name !== 'UNSL.96A'),
    ...withSources(fixtureMembers('D96A'), (m) => `d96a.zip > ${m}`),
  ];

  it('WP-920 AC3 two releases among the message files refuse without a release', () => {
    const error = caught(() => discoverDirectory(both()));
    expect(error.code).toBe('CONFLICT');
    expect(error.details).toEqual({
      role: 'release',
      roles: ['release'],
      reason: 'ambiguous',
      candidates: [
        candidate('ZZORDR_D.01B', 'd01b.zip > EDMD.ZIP > ZZORDR_D.01B', 'D.01B'),
        candidate('ZZMINI_D.96A', 'd96a.zip > ZZMINI_D.96A', 'D.96A'),
      ],
      missing: 'release',
    });
  });

  it('WP-920 AC3 with the release chosen, each release imports and the other is listed', () => {
    const asD01B = generateDirectory(both(), { release: 'D01B' });
    expect(asD01B.messages).toEqual(['ZZORDR_D01B']);
    expect(asD01B.discovery.ignored.map((i) => [i.name, i.reason])).toContainEqual([
      'TRSD.96A',
      'other-release',
    ]);
    const asD96A = generateDirectory(both(), { release: 'd.96a' });
    expect(asD96A.messages).toEqual(['ZZMINI_D96A', 'ZZTEST_D96A']);
    expect(asD96A.discovery.service.syntaxRules).toMatchObject({ own: true });
    const none = caught(() => discoverDirectory(both(), { release: 'D93A' }));
    expect(none.details).toMatchObject({
      role: 'messages',
      reason: 'release-mismatch',
      release: 'D93A',
    });
  });

  it('WP-920 AC3 directory suffixes that disagree with the messages refuse', () => {
    const members = d01b().map((m) => (m.name === 'EDSD.01B' ? { ...m, name: 'EDSD.96A' } : m));
    const error = caught(() => discoverDirectory(members));
    expect(error.code).toBe('CONFLICT');
    expect(error.details).toMatchObject({
      role: 'segments',
      reason: 'release-mismatch',
      candidates: [candidate('EDSD.96A', 'd01b.zip > EDSD.ZIP > EDSD.01B', '96A')],
      missing: 'TRSD.01B or EDSD.01B',
    });
    const codes = d01b().map((m) => (m.name === 'UNCL.01B' ? { ...m, name: 'UNCL.96A' } : m));
    expect(caught(() => discoverDirectory(codes)).details).toMatchObject({
      role: 'codes',
      reason: 'release-mismatch',
    });
  });

  it('WP-920 AC3 a message file whose own version or release differs from its suffix refuses', () => {
    for (const [line, version, release] of [
      ['Release      : 01A', 'D', '01A'],
      ['Version      : S', 'S', '01B'],
    ] as const) {
      const edited = d01b((m, t) =>
        m === 'ZZORDR_D.01B'
          ? t.replace(line.startsWith('Release') ? 'Release      : 01B' : 'Version      : D', line)
          : t,
      );
      const error = caught(() => discoverDirectory(edited));
      expect(error.code).toBe('CONFLICT');
      expect(error.details).toEqual({
        role: 'messages',
        reason: 'version-mismatch',
        file: 'ZZORDR_D.01B',
        source: 'd01b.zip > EDMD.ZIP > ZZORDR_D.01B',
        version,
        release,
        expected: { version: 'D', release: '01B' },
      });
      expect(error.message).toContain(`ZZORDR_D.01B says version ${version} release ${release}`);
    }
  });

  it('WP-920 AC3 release ids are read in either spelling and refused when malformed', () => {
    expect(parseReleaseId('d.01b')).toEqual({ id: 'D01B', version: 'D', release: '01B' });
    expect(releaseMetadata('D96A')).toMatchObject({
      known: true,
      label: 'UN/EDIFACT D.96A directory',
    });
    expect(caught(() => parseReleaseId('96A')).code).toBe('CONFIG_INVALID');
  });
});

describe('WP-920 AC4 service segments come from the input only', () => {
  it('WP-920 AC4 an ED.. directory without syntax rules and service codes names both and their archives', () => {
    const members = d01b().filter((m) => m.name !== 'D422_D.96A' && m.name !== 'UNSL.96A');
    const error = caught(() => discoverDirectory(members));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.details).toMatchObject({
      role: 'syntaxRules',
      roles: ['syntaxRules', 'serviceCodes'],
      archives: ['PART4_D.ZIP', 'PART4.ZIP', 'UNSL.ZIP'],
      hint: "D.01B: add D.96A's PART4_D.ZIP and UNSL.ZIP",
    });
    expect(error.message).toContain('has no syntax rules');
    expect(error.message).toContain('usually in PART4_D.ZIP or PART4.ZIP');
    expect(error.message).toContain('has no service code list');
    expect(error.message).toContain('usually in UNSL.ZIP');
    // An unknown release gets no hint: the hint is advice for known releases only.
    const unknown = [...release99Z()].filter(
      ([n]) => !n.startsWith('D422') && !n.startsWith('UNSL'),
    );
    expect(caught(() => discoverDirectory(new Map(unknown))).details).not.toHaveProperty('hint');
  });

  it('WP-920 AC4 added D.96A-style members are taken and recorded with their sources', () => {
    const discovery = discoverDirectory(d01b());
    expect(discovery.service.serviceCodes).toEqual({
      name: 'UNSL.96A',
      source: 'UNSL.ZIP > UNSL.96A',
      release: '96A',
      own: false,
    });
    // A candidate of the detected release wins over another release's.
    const ownRules = discoverDirectory([...d01b(), text('D422_D.01B', 'own\n')]);
    expect(ownRules.service.syntaxRules).toMatchObject({ name: 'D422_D.01B', own: true });
  });

  it('WP-920 AC4 two syntax rules candidates from other releases refuse as ambiguous', () => {
    const error = caught(() => discoverDirectory([...d01b(), text('D422_D.93A')]));
    expect(error.code).toBe('CONFLICT');
    expect(error.details).toMatchObject({
      role: 'syntaxRules',
      reason: 'ambiguous',
      candidates: [
        candidate('D422_D.96A', 'PART4_D.ZIP > D422_D.96A', 'D.96A'),
        candidate('D422_D.93A', 'extra.zip > D422_D.93A', 'D.93A'),
      ],
    });
  });
});

describe('WP-920 AC5 gaps per message, with no release table', () => {
  const withSegment = (tag: string, messages: string[]) => (member: string, t: string) =>
    messages.includes(member)
      ? t.replace(/(\n0010 {3}UNH [^\n]*)/, `$1\n0015   ${tag} Invented gap segment   C   1`)
      : t;

  it('WP-920 AC5 a message using an invented segment no input defines is skipped and listed', () => {
    const pack = generateDirectory(fixtureMembers('D96A', withSegment('QQQ', ['ZZMINI_D.96A'])));
    expect(pack.messages).toEqual(['ZZTEST_D96A']);
    expect(pack.skipped).toEqual([{ message: 'ZZMINI_D96A', segments: ['QQQ'] }]);
  });

  it('WP-920 AC5 inputs where every message is skipped refuse with the list', () => {
    const edit = withSegment('QQQ', ['ZZMINI_D.96A', 'ZZTEST_D.96A']);
    const error = caught(() => generateDirectory(fixtureMembers('D96A', edit)));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.details).toEqual({
      role: 'segments',
      reason: 'all-skipped',
      release: 'D96A',
      skipped: [
        { message: 'ZZMINI_D96A', segments: ['QQQ'] },
        { message: 'ZZTEST_D96A', segments: ['QQQ'] },
      ],
    });
    expect(error.message).toContain('ZZMINI_D96A: QQQ');
  });

  it('WP-920 AC5 undefinedSegments, borrowed and the release table fields are gone from the package', () => {
    const dir = new URL('../src/', import.meta.url);
    for (const file of readdirSync(dir)) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      expect(source, file).not.toMatch(/undefinedSegments|borrowed|requiredMembers|releaseConfig/);
      expect(source, file).not.toMatch(/\blayout:|\brequired: \[|\boptional: \[/);
    }
  });
});

describe('WP-920 AC6 the interactive directory is ignored and listed', () => {
  it('WP-920 AC6 ID.. members and members inside an ID.. archive are ignored even when they match a role', () => {
    const interactive: DirectoryMember[] = [
      text('IDSD.01B'),
      { ...text('ZZIACT_D.01B'), source: 'd01b.zip > IDMD.ZIP > ZZIACT_D.01B' },
      { ...text('UNCL.01B', 'other\n'), name: 'IDCD/UNCL.01B', source: 'IDCD/UNCL.01B' },
    ];
    const discovery = discoverDirectory([...d01b(), ...interactive]);
    expect(discovery.messages.map((m) => m.name)).toEqual(['ZZORDR_D.01B']);
    expect(discovery.codes).toHaveLength(1);
    expect(discovery.ignored).toEqual([
      { name: 'IDSD.01B', source: 'extra.zip > IDSD.01B', reason: 'interactive' },
      { name: 'ZZIACT_D.01B', source: 'd01b.zip > IDMD.ZIP > ZZIACT_D.01B', reason: 'interactive' },
      { name: 'UNCL.01B', source: 'IDCD/UNCL.01B', reason: 'interactive' },
    ]);
    expect(isInteractiveName('d01b/idmd.zip')).toBe(true);
    expect(isInteractiveName('EDMD.ZIP')).toBe(false);
  });

  it('WP-920 the name predicate accepts role members only', () => {
    for (const name of [
      'TRSD.96A',
      'edsd.01b',
      'd01b/EDCD.01B',
      'TRMD.96A',
      'ORDERS_D.96A',
      'UNCL.01B',
      'UNCL-12.96A',
      'D422_D.96A',
      'UNSL.96A',
    ])
      expect(isDirectoryMemberName(name), name).toBe(true);
    for (const name of [
      'TRSD.ZIP',
      'UNCL.ZIP',
      'PART4_D.ZIP',
      'README.TXT',
      'D100_D.96A',
      'IDSD.01B',
      'IDMDXX_D.01B',
      'AUDIT-D.96A',
    ])
      expect(isDirectoryMemberName(name), name).toBe(false);
  });
});

describe('WP-920 AC8 checksums are optional and compared by a pure function', () => {
  it('WP-920 AC8 compareChecksums returns matches, differs and unknown', () => {
    const known = releaseMetadata('D96A').sources;
    const part4 = known?.find((s) => s.name === 'PART4_D.ZIP')?.sha256 as string;
    expect(
      compareChecksums(
        [
          { name: 'part4_d.zip', sha256: part4.toUpperCase() },
          { name: 'TRSD.ZIP', sha256: 'a'.repeat(64) },
          { name: 'EXTRA.TXT', sha256: 'b'.repeat(64) },
        ],
        known,
      ),
    ).toEqual([
      { name: 'part4_d.zip', sha256: part4.toUpperCase(), status: 'matches', expected: part4 },
      {
        name: 'TRSD.ZIP',
        sha256: 'a'.repeat(64),
        status: 'differs',
        expected: known?.find((s) => s.name === 'TRSD.ZIP')?.sha256,
      },
      { name: 'EXTRA.TXT', sha256: 'b'.repeat(64), status: 'unknown' },
    ]);
    expect(compareChecksums([{ name: 'X', sha256: 'c' }], undefined)).toEqual([
      { name: 'X', sha256: 'c', status: 'unknown' },
    ]);
  });
});
