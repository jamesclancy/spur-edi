import { describe, expect, it } from 'vitest';
import {
  cutAtSentence,
  Describer,
  decodeCp437,
  fieldShape,
  joinParagraphs,
  MAX_DESCRIPTION,
  parseCodeListDirectory,
  parseCompositeDirectory,
  parseElementDirectory,
  parseMessageFile,
  parseRepresentation,
  parseSegmentDirectory,
  parseServiceSegments,
  sentenceCase,
  stripIndicator,
} from '../src/index.ts';
import { encodeCp437, fixtureText } from './helpers.ts';

const SEP = '─'.repeat(70);

describe('directory text helpers', () => {
  it('WP-111 REQ-GRM-011 decodes code page 437 box drawing and CRLF line ends', () => {
    const bytes = Uint8Array.from([
      0xc4, 0xc4, 0x20, 0x82, 0x0d, 0x0a, 0x41, 0x20, 0x20, 0x0d, 0x0a, 0xd9,
    ]);
    expect(decodeCp437(bytes)).toBe('── é\nA\n┘');
    expect(decodeCp437(encodeCp437('┐│┴ ü'))).toBe('┐│┴ ü');
  });

  it('WP-111 REQ-GRM-011 blanks margin change indicators without moving columns', () => {
    expect(stripIndicator('* 1001  Name')).toBe('  1001  Name');
    expect(stripIndicator('#|     11 Code')).toBe('       11 Code');
    expect(stripIndicator('    | TMD    NAME')).toBe('      TMD    NAME');
    expect(stripIndicator('010   C817  NAME')).toBe('010   C817  NAME');
    expect(stripIndicator('       - a bullet in deep text')).toBe('       - a bullet in deep text');
  });

  it('WP-111 REQ-GRM-016 turns upper-case directory names into sentence case', () => {
    expect(sentenceCase('BEGINNING OF  MESSAGE')).toBe('Beginning of message');
    expect(sentenceCase('Document/message name, coded')).toBe('Document/message name, coded');
    expect(joinParagraphs([['  one', 'two  '], [], ['three']])).toBe('one two\n\nthree');
  });

  it('WP-111 REQ-GRM-011 maps representations to section 9 field types (n is R)', () => {
    expect(fieldShape(parseRepresentation('an..35'))).toEqual({ type: 'AN', max: 35 });
    expect(fieldShape(parseRepresentation('a3'))).toEqual({ type: 'A', min: 3, max: 3 });
    expect(fieldShape(parseRepresentation('n..15'))).toEqual({ type: 'R', max: 15 });
    expect(() => parseRepresentation('x..3')).toThrow(/unknown EDIFACT representation/);
  });
});

describe('AC7 descriptions up to 4,000 characters', () => {
  it('WP-111 AC7 REQ-GRM-015 cuts long text at the last sentence boundary that fits', () => {
    const sentence = 'This sentence is exactly forty-four chars. ';
    const long = sentence.repeat(100);
    const cut = cutAtSentence(long);
    expect(cut.length).toBeLessThanOrEqual(MAX_DESCRIPTION);
    expect(cut.endsWith('chars.')).toBe(true);
    expect(long.startsWith(cut)).toBe(true);
    expect(cutAtSentence('short. text')).toBe('short. text');
    expect(cutAtSentence('One. Two three four', 12)).toBe('One.');
    expect(cutAtSentence('no sentence end at all here', 12)).toBe('no sentence');
    expect(cutAtSentence('abcdefghijklmnop', 5)).toBe('abcde');
    expect(cutAtSentence('Ends right here. More', 16)).toBe('Ends right here.');
  });

  it('WP-111 AC7 REQ-GRM-015 records each cut entry once, sorted by kind and id', () => {
    const describer = new Describer(10);
    expect(describer.describe('element', '9002', 'Short.')).toBe('Short.');
    expect(describer.describe('segment', 'WGT', 'First one. Second one.')).toBe('First one.');
    describer.describe('element', '9005', 'A long text. That goes on.');
    describer.describe('element', '9001', 'A long text. That goes on.');
    describer.describe('element', '9001', 'A long text. That goes on.');
    expect(describer.describe('element', '9003', undefined)).toBeUndefined();
    expect(describer.describe('element', '9003', '')).toBeUndefined();
    expect(describer.cut()).toEqual([
      { kind: 'element', id: '9001', length: 26 },
      { kind: 'element', id: '9005', length: 26 },
      { kind: 'segment', id: 'WGT', length: 22 },
    ]);
  });
});

describe('TRED data element parser', () => {
  const elements = parseElementDirectory(fixtureText('TRED.96A'));

  it('WP-111 REQ-GRM-016 reads name, description paragraphs, representation and note', () => {
    expect([...elements.keys()]).toEqual(['9001', '9002', '9003', '9004', '9005']);
    expect(elements.get('9002')).toEqual({
      id: '9002',
      name: 'Widget name',
      description: 'Name of the widget in plain language, as the maker spells it.',
      note: 'Invented fixture element for the importer tests. A second sentence of the note.',
      repr: 'an..35',
    });
    expect(elements.get('9003')?.repr).toBe('n..6');
    expect(elements.get('9005')?.description).toBe(
      'Text that goes with a widget.\n\nA second paragraph of the description.',
    );
  });

  it('WP-111 REQ-GRM-011 rejects an element without a valid representation', () => {
    expect(() => parseElementDirectory(`pre\n${SEP}\n   9009  Bad\n\n   Desc: x\n`)).toThrow(
      /element 9009 has no valid Repr/,
    );
    expect(() => parseElementDirectory(`pre\n${SEP}\n   what is this\n`)).toThrow(
      /cannot read entry header/,
    );
  });
});

describe('TRCD composite parser', () => {
  const composites = parseCompositeDirectory(fixtureText('TRCD.96A'));

  it('WP-111 REQ-GRM-016 reads components with status, representation and wrapped names', () => {
    expect(composites.get('Z901')).toEqual({
      id: 'Z901',
      name: 'WIDGET IDENTIFICATION',
      description: 'Identification of a widget by code and name, code preferred.',
      components: [
        { id: '9001', name: 'Widget kind, coded', status: 'M', repr: 'an..3' },
        { id: '9002', name: 'Widget name', status: 'C', repr: 'an..35' },
      ],
    });
    const z902 = composites.get('Z902');
    expect(z902?.description).toBe('Up to three lines of free note.');
    expect(z902?.components.map((c) => c.id)).toEqual(['9005', '9005', '9005']);
    expect(z902?.components[2]?.name).toBe(
      'Free note with an unusually long name that wraps onto the next line',
    );
  });

  it('WP-111 REQ-GRM-011 rejects a composite with stray lines or no components', () => {
    expect(() =>
      parseCompositeDirectory(`p\n${SEP}\n      Z909  X\n\n010   9001   Name  C  an..3\nodd\n`),
    ).toThrow(/unexpected line/);
    expect(() => parseCompositeDirectory(`p\n${SEP}\n      Z909  X\n\n      Desc: none\n`)).toThrow(
      /no components/,
    );
    expect(() =>
      parseCompositeDirectory(`p\n${SEP}\n      Z909  X\n\n010   9001   Name only\n`),
    ).toThrow(/cannot read status/);
    expect(() =>
      parseCompositeDirectory(`p\n${SEP}\n      Z909  X\n\n010   9001   Name  C\n`),
    ).toThrow(/component 9001 has no representation/);
  });
});

describe('TRSD segment parser', () => {
  const segments = parseSegmentDirectory(fixtureText('TRSD.96A'));

  it('WP-111 REQ-GRM-016 reads simple elements and composites with their components', () => {
    const wgt = segments.get('WGT');
    expect(wgt?.name).toBe('WIDGET DETAILS');
    expect(wgt?.description).toBe(
      'To give the details of one widget in an invented fixture message.',
    );
    expect(wgt?.elements).toEqual([
      {
        id: 'Z901',
        name: 'WIDGET IDENTIFICATION',
        status: 'M',
        components: [
          { id: '9001', name: 'Widget kind, coded', status: 'M', repr: 'an..3' },
          { id: '9002', name: 'Widget name', status: 'C', repr: 'an..35' },
        ],
      },
      { id: '9003', name: 'WIDGET COUNT', status: 'C', repr: 'n..6' },
      { id: '9004', name: 'WIDGET COLOUR, CODED', status: 'C', repr: 'a3' },
    ]);
  });

  it('WP-111 REQ-GRM-011 handles change indicators and names wrapped before the status', () => {
    const nte = segments.get('NTE');
    expect(nte?.description).toBe('To carry free notes.');
    expect(nte?.elements.map((e) => e.id)).toEqual(['9001', 'Z902', '9001']);
    expect(nte?.elements[1]?.components?.[2]).toEqual({
      id: '9005',
      name: 'Free note with an unusually long name that wraps',
      status: 'C',
      repr: 'an..70',
    });
  });

  it('WP-111 REQ-GRM-011 rejects stray lines and empty composites', () => {
    expect(() =>
      parseSegmentDirectory(
        `p\n${SEP}\n      ZZZ    X\n\n020   9003  COUNT  C  n..6\n      9001   Orphan  C  an..3\n`,
      ),
    ).toThrow(/unexpected line/);
    expect(() =>
      parseSegmentDirectory(`p\n${SEP}\n      ZZZ    X\n\n010   Z901  COMPOSITE    C\n`),
    ).toThrow(/composite Z901 has no components/);
  });
});

describe('UNCL and UNSL code list parser', () => {
  const codes = parseCodeListDirectory(fixtureText('UNCL-1.96A'));

  it('WP-111 AC3 REQ-CL-002 reads a meaning per code, wrapped names and descriptions', () => {
    const list = codes.get('9001');
    expect(list?.name).toBe('Widget kind, coded');
    expect(list?.description).toBe('Code telling which kind of widget is meant.');
    expect(list?.codes).toEqual([
      { code: 'A', name: 'Small widget', description: 'A widget that fits in one hand.' },
      {
        code: 'B',
        name: 'Large widget with a name that runs on and on until it wraps',
        description: 'A widget that needs two hands.\n\nIt also has a second paragraph.',
      },
      { code: '10', name: 'Spare widget' },
      { code: '11', name: 'Broken widget' },
    ]);
    expect(codes.get('9004')?.codes.map((c) => c.code)).toEqual(['RED', 'BLU']);
  });

  it('WP-111 AC3 REQ-CL-002 reads the service code list layout', () => {
    const service = parseCodeListDirectory(fixtureText('UNSL.96A'), 'UNSL');
    expect(service.get('0065')?.codes).toEqual([
      { code: 'ZZTEST', name: 'Invented test message' },
      { code: 'ZZMINI', name: 'Invented small message' },
    ]);
  });

  it('WP-111 REQ-GRM-011 rejects lines that are neither codes nor descriptions', () => {
    const bad = `p\n${SEP}\n  9001  X\n\n  Repr: an..3\n\n        A Code\n   stray\n`;
    expect(() => parseCodeListDirectory(bad)).toThrow(/unexpected line "stray"/);
  });
});

describe('syntax rules service segments (annex B)', () => {
  const service = parseServiceSegments(fixtureText('D422_D.96A'));

  it('WP-111 REQ-GRM-016 reads UNH with its composite, wrapped names and remarks', () => {
    expect([...service.segments.keys()]).toEqual(['UNH', 'UNT', 'UNS']);
    const unh = service.segments.get('UNH');
    expect(unh?.name).toBe('Message Header');
    expect(unh?.description).toBe('To start a message (fixture wording)');
    expect(unh?.elements.map((e) => e.id)).toEqual(['0062', 'S009', '0068']);
    expect(unh?.elements[1]?.components?.map((c) => `${c.id}${c.status}${c.repr}`)).toEqual([
      '0065Man..6',
      '0052Man..3',
      '0054Man..3',
      '0051Man..2',
      '0057Can..6',
    ]);
    expect(unh?.elements[1]?.components?.[4]?.name).toBe('Association assigned code');
    expect(unh?.elements[2]).toEqual({
      id: '0068',
      name: 'Common access reference',
      status: 'C',
      repr: 'an..35',
    });
    expect(service.remarks.get('UNH/0052')).toBe('Version of the message type');
    expect(service.remarks.get('UNH/0068')).toBe('Links transfers');
  });

  it('WP-111 REQ-GRM-016 reads UNT names wrapped onto a second line', () => {
    const unt = service.segments.get('UNT');
    expect(unt?.elements[0]).toEqual({
      id: '0074',
      name: 'Number of segments in the message',
      status: 'M',
      repr: 'n..6',
    });
    expect(service.remarks.get('UNT/0074')).toBe('Count of segments from UNH to UNT');
  });

  it('WP-111 REQ-GRM-011 rejects a service segment without data elements', () => {
    expect(() => parseServiceSegments(' Segment: UNX, Empty\n Function: none\n')).toThrow(
      /UNX has no data elements/,
    );
  });
});

describe('message file parser', () => {
  const message = parseMessageFile(fixtureText('ZZTEST_D.96A'), 'ZZTEST');

  it('WP-111 REQ-GRM-016 reads identification, name and functional definition', () => {
    expect(message).toMatchObject({
      type: 'ZZTEST',
      version: 'D',
      release: '96A',
      agency: 'UN',
      name: 'Invented test message',
      description:
        'A message for counting widgets between two invented parties.\n\nIt has a second paragraph.',
    });
  });

  it('WP-111 REQ-GRM-011 reads nested groups, closings and change indicators', () => {
    const summary = (nodes: typeof message.structure): unknown[] =>
      nodes.map((n) =>
        n.kind === 'group'
          ? { sg: n.number, status: n.status, repeat: n.repeat, children: summary(n.children) }
          : `${n.tag}${n.status}${n.repeat}`,
      );
    expect(summary(message.structure)).toEqual([
      'UNHM1',
      {
        sg: 1,
        status: 'M',
        repeat: 99,
        children: [
          'WGTM1',
          'NTEC9',
          { sg: 2, status: 'C', repeat: 5, children: ['NTEM1'] },
          {
            sg: 3,
            status: 'C',
            repeat: 2,
            children: ['WGTM1', { sg: 4, status: 'C', repeat: 3, children: ['NTEM1'] }],
          },
        ],
      },
      'UNSM1',
      'UNTM1',
    ]);
  });

  it('WP-111 REQ-GRM-016 reads segment and group clarifications by position', () => {
    expect(message.clarifications.get('0010')).toBe('A service segment starting the message.');
    expect(message.clarifications.get('0020')).toBe('A group of segments describing one widget.');
    expect(message.clarifications.get('0050')).toBe('Notes on the widget.');
    expect(message.clarifications.get('0080')).toBe('Splits detail and summary.');
    expect(message.clarifications.has('0040')).toBe(false);
  });

  it('WP-111 REQ-GRM-011 parses a message with no clarification or functional definition', () => {
    const mini = parseMessageFile(fixtureText('ZZMINI_D.96A'));
    expect(mini.description).toBeUndefined();
    expect(mini.clarifications.size).toBe(0);
    expect(mini.agency).toBe('UN');
  });

  it('WP-111 REQ-GRM-011 rejects broken segment tables', () => {
    const head =
      '   CONTENTS\n\n  Bad\n\n    Message Type : ZZBAD\n    Version      : D\n    Release      : 96A\n';
    const table = '4.3.1  Segment table\n\n';
    expect(() => parseMessageFile(`${head}${table}0010   UNH Header  M   1──┘\n`)).toThrow(
      /not open/,
    );
    expect(() =>
      parseMessageFile(
        `${head}${table}0010       ───── Segment group 1  ── C   1──┐\n0020   UNH Header  M   1\n`,
      ),
    ).toThrow(/group 1 open/);
    expect(() => parseMessageFile(`${head}${table}0010   unh lower case  M   1 x\n`)).toThrow(
      /cannot read segment table line/,
    );
    expect(() => parseMessageFile(`${head}${table}`)).toThrow(/empty segment table/);
    expect(() => parseMessageFile(`${head}`)).toThrow(/no 4.3.1 Segment table/);
    expect(() => parseMessageFile(`   CONTENTS\n${table}`)).toThrow(/no Message Type/);
    expect(() =>
      parseMessageFile(
        `    Message Type : ZZBAD\n    Version      : D\n    Release      : 96A\n${table}`,
      ),
    ).toThrow(/no CONTENTS block/);
  });
});
