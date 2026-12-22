import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  type EdifactInterchangeHeader,
  edifactHeaderFrom,
  type Node,
  parseEdifactInterchange,
  writeEdifactInterchange,
} from '../src/index.ts';
import { ordersGrammar } from './grammar.ts';

// WP-116: optional UNB and UNG elements and the repetition separator of the EDIFACT envelope
// settings (REQ-ENV-002 as amended by Q-172 and Q-173, passwords per Q-199).
const grammar = ordersGrammar();
const latin1 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'latin1'));
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

const RECIPIENT_PASSWORD = 'PW-S005-X1';
const APPLICATION_PASSWORD = 'PW-UNG-Y2';

/** One message of `type` with `ref` as its reference; 8 segments. */
const message = (ref = '1', type = 'ORDERS', nad = "NAD+BY+5412345000013::9'"): string =>
  `UNH+${ref}+${type}:D:96A:UN'BGM+220+PO-${ref}+9'DTM+137:20261221:102'${nad}` +
  `LIN+1++4000862141404:EN'QTY+21:48.5'UNS+S'UNT+8+${ref}'`;

const tree = (ref = '1', type = 'ORDERS', nad?: string): Node => {
  const input = `UNB+UNOC:4+S+R+20261221:1200+REF1'${message(ref, type, nad)}UNZ+1+REF1'`;
  const doc = parseEdifactInterchange(latin1(input), grammar).documents[0];
  if (doc === undefined) throw new Error('no document');
  return doc.tree;
};
const docs = (...types: string[]) =>
  types.map((type, i) => ({ tree: tree(String(i + 1), type), grammar }));

type Settings = EdifactInterchangeHeader['settings'];

const header = (
  over: Partial<Settings> = {},
  rest: Partial<Omit<EdifactInterchangeHeader, 'settings'>> = {},
): EdifactInterchangeHeader => ({
  settings: {
    editype: 'edifact',
    unaEmission: 'never',
    syntaxIdentifier: 'UNOC',
    syntaxVersion: '3',
    sender: { id: 'SENDER1', qualifier: '14' },
    recipient: { id: 'RECEIVER1', qualifier: 'ZZ' },
    testIndicator: false,
    ...over,
  },
  reference: 'REF1',
  date: '261221',
  time: '1200',
  ...rest,
});

const FULL: Partial<Settings> = {
  sender: { id: 'SENDER1', qualifier: '14', routing: 'REVROUTE' },
  recipient: { id: 'RECEIVER1', qualifier: 'ZZ', routing: 'ROUTE' },
  recipientReferenceRef: 'secret://partner/s005',
  recipientReferenceQualifier: 'AA',
  applicationReference: 'ORDERS',
  processingPriority: 'A',
  acknowledgementRequest: true,
  agreementId: 'AGR-1',
  testIndicator: true,
};
const GROUPS: Settings['groups'] = {
  sender: { id: 'GS', qualifier: '14' },
  recipient: { id: 'GR', qualifier: 'ZZ' },
  applicationPasswordRef: 'secret://partner/ung',
};
const PASSWORDS = { recipient: RECIPIENT_PASSWORD, application: APPLICATION_PASSWORD };

const write = (h: EdifactInterchangeHeader, d = docs('ORDERS')) => {
  const out = writeEdifactInterchange(d, h);
  expect(out.issues).toEqual([]);
  return text(out.bytes);
};

const thrown = (fn: () => unknown): SpurError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('did not throw');
};

describe('WP-116 optional UNB and UNG elements', () => {
  it('REQ-ENV-002 Q-173 writes every optional unb element when set', () => {
    const out = write(header(FULL, { passwords: PASSWORDS }));
    expect(out).toBe(
      `UNB+UNOC:3+SENDER1:14:REVROUTE+RECEIVER1:ZZ:ROUTE+261221:1200+REF1+${RECIPIENT_PASSWORD}:AA` +
        `+ORDERS+A+1+AGR-1+1'${message()}UNZ+1+REF1'`,
    );
  });

  it('REQ-ENV-002 REQ-GRM-010 Q-173 leaves unset elements empty and trims trailing empties', () => {
    expect(write(header({ processingPriority: 'B' }))).toBe(
      `UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1+++B'${message()}UNZ+1+REF1'`,
    );
    expect(write(header({ recipient: { id: 'R', routing: 'RT' }, agreementId: 'X' }))).toBe(
      `UNB+UNOC:3+SENDER1:14+R::RT+261221:1200+REF1+++++X'${message()}UNZ+1+REF1'`,
    );
    expect(
      write(header({ recipientReferenceQualifier: 'AA', acknowledgementRequest: false })),
    ).toBe(`UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1+:AA'${message()}UNZ+1+REF1'`);
  });

  it('REQ-ENV-002 REQ-GRM-010 with none set the bytes are as before', () => {
    expect(write(header())).toBe(
      `UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1'${message()}UNZ+1+REF1'`,
    );
    expect(write(header({ applicationReference: 'APP', testIndicator: true }))).toBe(
      `UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1++APP++++1'${message()}UNZ+1+REF1'`,
    );
  });

  it('REQ-ENV-002 Q-173 writes ung 0058 from passwords.application in its position', () => {
    const out = write(header({ groups: GROUPS }, { passwords: PASSWORDS }));
    expect(out).toContain(`UNG+ORDERS+GS:14+GR:ZZ+261221:1200+1+UN+D:96A+${APPLICATION_PASSWORD}'`);
    expect(out).toContain(`+REF1+${RECIPIENT_PASSWORD}'`);
  });

  it('REQ-ENV-002 Q-173 a run of one message type per group, each with 0058', () => {
    const out = write(
      header({ ...FULL, groups: GROUPS }, { passwords: PASSWORDS }),
      docs('ORDERS', 'ORDERS', 'INVOIC', 'ORDERS'),
    );
    const ungs = out.split("'").filter((seg) => seg.startsWith('UNG+'));
    expect(ungs).toEqual([
      `UNG+ORDERS+GS:14+GR:ZZ+261221:1200+1+UN+D:96A+${APPLICATION_PASSWORD}`,
      `UNG+INVOIC+GS:14+GR:ZZ+261221:1200+2+UN+D:96A+${APPLICATION_PASSWORD}`,
      `UNG+ORDERS+GS:14+GR:ZZ+261221:1200+3+UN+D:96A+${APPLICATION_PASSWORD}`,
    ]);
    expect(out.split("'").filter((seg) => seg.startsWith('UNE+'))).toEqual([
      'UNE+2+1',
      'UNE+1+2',
      'UNE+1+3',
    ]);
    expect(out).toMatch(/UNZ\+3\+REF1'$/);
  });

  it('REQ-ENV-002 a password with service characters is released', () => {
    const out = write(header({}, { passwords: { recipient: "A+B'C" } }));
    expect(out).toContain("+REF1+A?+B?'C'");
  });
});

describe('WP-116 repetition separator', () => {
  const repeated = (): Node => tree('1', 'ORDERS', "NAD+BY+A::9*B::9'");

  it('REQ-ENV-002 Q-172 a version 4 repetition separator joins repetitions and goes in UNA 5', () => {
    const d = [{ tree: repeated(), grammar }];
    const v4 = { syntaxVersion: '4' as const, repetitionSeparator: '^' };
    const plain = write(header({ ...v4, unaEmission: 'when-non-default' }), d);
    expect(plain.startsWith("UNA:+.?^'UNB+UNOC:4+")).toBe(true);
    expect(plain).toContain("NAD+BY+A::9^B::9'");
    const always = write(header({ ...v4, unaEmission: 'always' }), d);
    expect(always.startsWith("UNA:+.?^'")).toBe(true);
    // The header's repetition overrides the setting.
    const over = write(header({ ...v4, unaEmission: 'always' }, { repetition: '!' }), d);
    expect(over.startsWith("UNA:+.?!'")).toBe(true);
    expect(over).toContain("NAD+BY+A::9!B::9'");
  });

  it('REQ-ENV-002 Q-172 without the setting the version default applies', () => {
    const d = [{ tree: repeated(), grammar }];
    expect(write(header({ syntaxVersion: '4', unaEmission: 'always' }), d)).toMatch(
      /^UNA:\+\.\?\*'.*NAD\+BY\+A::9\*B::9'/,
    );
    expect(write(header({ syntaxVersion: '4' }), d)).not.toContain('UNA');
  });

  it('REQ-ENV-002 Q-172 a repetition separator before syntax version 4 is CONFIG_INVALID', () => {
    for (const syntaxVersion of ['1', '2', '3'] as const) {
      const error = thrown(() =>
        writeEdifactInterchange(
          docs('ORDERS'),
          header({ syntaxVersion, repetitionSeparator: '^' }),
        ),
      );
      expect(error.code).toBe('CONFIG_INVALID');
    }
  });

  it('REQ-GRM-006 Q-172 the header repetition is written at any syntax version', () => {
    // The version 4 rule governs the stored setting; the header carries a parsed UNA character.
    const out = write(header({ unaEmission: 'always' }, { repetition: '*' }), docs('ORDERS'));
    expect(out.startsWith("UNA:+.?*'UNB+UNOC:3+")).toBe(true);
  });

  it('REQ-ENV-002 Q-172 a repetition separator equal to another service character is CONFIG_INVALID', () => {
    for (const repetitionSeparator of ['+', ':', '?', "'"]) {
      const error = thrown(() =>
        writeEdifactInterchange(
          docs('ORDERS'),
          header({ syntaxVersion: '4', unaEmission: 'always', repetitionSeparator }),
        ),
      );
      expect(error.code).toBe('CONFIG_INVALID');
    }
  });

  it('REQ-ENV-002 Q-172 a non-default repetition separator with UNA emission never is CONFIG_INVALID', () => {
    const error = thrown(() =>
      writeEdifactInterchange(
        docs('ORDERS'),
        header({ syntaxVersion: '4', repetitionSeparator: '^' }),
      ),
    );
    expect(error.code).toBe('CONFIG_INVALID');
  });
});

describe('WP-116 password references', () => {
  const noPassword = (error: SpurError): void => {
    const all = JSON.stringify({ message: error.message, details: error.details });
    expect(all).not.toContain(RECIPIENT_PASSWORD);
    expect(all).not.toContain(APPLICATION_PASSWORD);
  };

  it('REQ-DB-006 Q-199 a reference set without its resolved value is CONFIG_INVALID', () => {
    const recipient = thrown(() =>
      writeEdifactInterchange(
        docs('ORDERS'),
        header(
          { recipientReferenceRef: 'secret://x' },
          {
            passwords: { application: APPLICATION_PASSWORD },
          },
        ),
      ),
    );
    expect(recipient.code).toBe('CONFIG_INVALID');
    expect(recipient.details).toEqual({ missing: ['passwords.recipient'] });
    noPassword(recipient);
    const application = thrown(() =>
      writeEdifactInterchange(
        docs('ORDERS'),
        header({ groups: GROUPS }, { passwords: { recipient: RECIPIENT_PASSWORD } }),
      ),
    );
    expect(application.code).toBe('CONFIG_INVALID');
    expect(application.details).toEqual({ missing: ['passwords.application'] });
    noPassword(application);
  });

  it('REQ-DB-006 Q-199 an invalid password is CONFIG_INVALID without its value', () => {
    const long = `${RECIPIENT_PASSWORD}-TOO-LONG-FOR-S005`;
    const error = thrown(() =>
      writeEdifactInterchange(docs('ORDERS'), header({}, { passwords: { recipient: long } })),
    );
    expect(error.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain(long);
    noPassword(error);
  });

  it('REQ-DB-006 Q-199 a password outside the charset is reported without its value', () => {
    const out = writeEdifactInterchange(
      docs('ORDERS'),
      header({ syntaxIdentifier: 'UNOA' }, { passwords: { recipient: 'pw-ü' } }),
    );
    expect(out.issues.map((i) => i.code)).toContain('FIELD_INVALID');
    expect(JSON.stringify(out.issues)).not.toContain('pw-ü');
  });
});

describe('WP-116 passthrough', () => {
  const FULL_INPUT =
    `UNA:+.? 'UNB+UNOC:3+SENDER1:14:REVROUTE+RECEIVER1:ZZ:ROUTE+261221:1200+REF1+${RECIPIENT_PASSWORD}:AA` +
    `+ORDERS+A+1+AGR-1+1'UNG+ORDERS+GS:14+GR:ZZ+261221:1200+G1+UN+D:96A+${APPLICATION_PASSWORD}'` +
    `${message()}UNE+1+G1'UNZ+1+REF1'`;

  const roundTrip = (input: string): string => {
    const parsed = parseEdifactInterchange(latin1(input), grammar);
    expect(parsed.issues).toEqual([]);
    const first = parsed.interchanges[0];
    if (first === undefined) throw new Error('no interchange');
    return write(
      edifactHeaderFrom(first),
      parsed.documents.map((d) => ({ tree: d.tree, grammar })),
    );
  };

  it('REQ-GRM-006 Q-173 Q-199 every optional element survives edifactHeaderFrom', () => {
    const parsed = parseEdifactInterchange(latin1(FULL_INPUT), grammar);
    const h = edifactHeaderFrom(parsed.interchanges[0] as never);
    expect(h.passwords).toEqual(PASSWORDS);
    expect(h.settings).toMatchObject({
      sender: { routing: 'REVROUTE' },
      recipient: { routing: 'ROUTE' },
      recipientReferenceQualifier: 'AA',
      processingPriority: 'A',
      acknowledgementRequest: true,
      agreementId: 'AGR-1',
    });
    expect(JSON.stringify(h.settings)).not.toContain(RECIPIENT_PASSWORD);
    expect(JSON.stringify(h.settings)).not.toContain(APPLICATION_PASSWORD);
    expect(roundTrip(FULL_INPUT)).toBe(FULL_INPUT);
  });

  it('REQ-GRM-006 Q-172 a UNA repetition separator is carried into the settings', () => {
    const input = `UNA:+.?^'UNB+UNOC:4+S+R+20261221:1200+REF1'${message('1', 'ORDERS', "NAD+BY+A::9^B::9'")}UNZ+1+REF1'`;
    const parsed = parseEdifactInterchange(latin1(input), grammar);
    const h = edifactHeaderFrom(parsed.interchanges[0] as never);
    expect(h.settings.repetitionSeparator).toBe('^');
    expect(h.repetition).toBeUndefined();
    expect(roundTrip(input)).toBe(input);
  });

  it('REQ-GRM-006 Q-172 a UNA repetition character before syntax version 4 round-trips', () => {
    const input = `UNA:+.?*'UNB+UNOC:3+S+R+261221:1200+REF1'${message()}UNZ+1+REF1'`;
    const parsed = parseEdifactInterchange(latin1(input), grammar);
    const h = edifactHeaderFrom(parsed.interchanges[0] as never);
    expect(h.repetition).toBe('*');
    expect(h.settings.repetitionSeparator).toBeUndefined();
    expect(roundTrip(input)).toBe(input);
  });

  it('REQ-GRM-006 Q-173 only the first group 0058 is carried into the passwords', () => {
    const group = (ref: string, type: string, pw: string): string =>
      `UNG+${type}+GS:14+GR:ZZ+261221:1200+${ref}+UN+D:96A+${pw}'${message(ref, type)}UNE+1+${ref}'`;
    // Two groups, since each run of one message type is a group (Q-173).
    const input =
      `UNB+UNOC:3+S+R+261221:1200+REF1'${group('1', 'ORDERS', 'PW-ONE')}` +
      `${group('2', 'INVOIC', 'PW-TWO')}UNZ+2+REF1'`;
    const parsed = parseEdifactInterchange(latin1(input), grammar);
    expect(parsed.issues).toEqual([]);
    const h = edifactHeaderFrom(parsed.interchanges[0] as never);
    expect(h.passwords).toEqual({ application: 'PW-ONE' });
    const out = write(
      h,
      parsed.documents.map((d) => ({ tree: d.tree, grammar })),
    );
    // Both groups are written with the first group's 0058.
    expect(out.match(/\+D:96A\+PW-ONE'/g)).toHaveLength(2);
    expect(out).not.toContain('PW-TWO');
  });

  it('REQ-GRM-006 an interchange without optional elements carries none', () => {
    const input = `UNB+UNOC:4+S+R+20261221:1200+REF1'${message()}UNZ+1+REF1'`;
    const parsed = parseEdifactInterchange(latin1(input), grammar);
    const h = edifactHeaderFrom(parsed.interchanges[0] as never);
    expect(h.passwords).toBeUndefined();
    expect(h.settings.repetitionSeparator).toBeUndefined();
    expect(Object.keys(h.settings).sort()).toEqual(
      [
        'editype',
        'recipient',
        'sender',
        'syntaxIdentifier',
        'syntaxVersion',
        'testIndicator',
        'unaEmission',
      ].sort(),
    );
    expect(roundTrip(input)).toBe(input);
  });
});
