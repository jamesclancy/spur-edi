import { SpurError } from '@spur/domain';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  COMMON_INBOUND_DEFAULTS,
  createNameFilter,
  globToRegExp,
  inboundSettingsSchema,
  parseCommonInboundSettings,
} from '../src/common-settings.ts';

describe('common inbound settings', () => {
  const schema = inboundSettingsSchema({ host: z.string() });

  it('REQ-CH-002 applies defaults and composes with the type fields', () => {
    expect(schema.parse({ host: 'h' })).toEqual({ host: 'h', ...COMMON_INBOUND_DEFAULTS });
  });

  it('REQ-CH-002 rejects moveTo misuse, bad regexes and unknown keys', () => {
    expect(schema.safeParse({ host: 'h', postAction: 'move' }).success).toBe(false);
    expect(schema.safeParse({ host: 'h', moveTo: 'x' }).success).toBe(false);
    expect(schema.safeParse({ host: 'h', include: { kind: 'regex', pattern: '(' } }).success).toBe(
      false,
    );
    expect(schema.safeParse({ host: 'h', other: 1 }).success).toBe(false);
    expect(schema.safeParse({ host: 'h', postAction: 'move', moveTo: 'done' }).success).toBe(true);
  });

  it('REQ-CH-003 Q-254 duplicatePolicy defaults to error and duplicateWindowDays to 30', () => {
    expect(schema.parse({ host: 'h' })).toMatchObject({
      duplicatePolicy: 'error',
      duplicateWindowDays: 30,
    });
    // Settings stored before these fields existed, or of a type without them.
    expect(parseCommonInboundSettings({ host: 'h' })).toMatchObject({
      duplicatePolicy: 'error',
      duplicateWindowDays: 30,
    });
  });

  it('REQ-CH-003 Q-254 accepts the three policies and whole days from 1 to 365', () => {
    const valid = (over: object) => schema.safeParse({ host: 'h', ...over }).success;
    for (const duplicatePolicy of ['skip', 'error', 'allow']) {
      expect(valid({ duplicatePolicy })).toBe(true);
    }
    expect(valid({ duplicatePolicy: 'ignore' })).toBe(false);
    expect([1, 365].map((duplicateWindowDays) => valid({ duplicateWindowDays }))).toEqual([
      true,
      true,
    ]);
    expect([0, 1.5, 366].map((duplicateWindowDays) => valid({ duplicateWindowDays }))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('REQ-CON-003 parseCommonInboundSettings fails with CONFIG_INVALID', () => {
    expect(() => parseCommonInboundSettings({ maxConcurrency: 99 })).toThrow(SpurError);
    expect(parseCommonInboundSettings({}).postAction).toBe('leave');
  });
});

describe('name filters', () => {
  it.each([
    ['*.edi', 'a.edi', true],
    ['*.edi', 'a.EDI', false],
    ['*.edi', 'dir/a.edi', false],
    ['ORD?.x12', 'ORD1.x12', true],
    ['ORD?.x12', 'ORD12.x12', false],
    ['[ab]*.txt', 'b1.txt', true],
    ['[!ab]*.txt', 'b1.txt', false],
    ['[!ab]*.txt', 'c1.txt', true],
    ['a+b(1).edi', 'a+b(1).edi', true],
    ['a[.edi', 'a[.edi', true],
    ['[a-c]x', 'bx', true],
  ])('REQ-CH-002 glob %s on %s is %s', (glob, name, expected) => {
    expect(globToRegExp(glob).test(name)).toBe(expected);
  });

  it('REQ-CH-002 a glob without wildcards matches only the literal name (property)', () => {
    const literal = fc.stringMatching(/^[A-Za-z0-9 ._+()$^|{}-]{1,30}$/);
    fc.assert(
      fc.property(literal, literal, (a, b) => {
        expect(globToRegExp(a).test(a)).toBe(true);
        expect(globToRegExp(a).test(b)).toBe(a === b);
      }),
    );
  });

  it('REQ-CH-002 * matches any prefix and suffix without a slash (property)', () => {
    const part = fc.stringMatching(/^[A-Za-z0-9._-]{0,15}$/);
    fc.assert(
      fc.property(part, part, part, (prefix, middle, suffix) => {
        const filter = createNameFilter({ kind: 'glob', pattern: `${prefix}*${suffix}` });
        expect(filter(`${prefix}${middle}${suffix}`)).toBe(true);
        expect(filter(`${prefix}/${middle}${suffix}`)).toBe(false);
      }),
    );
  });

  it('REQ-CH-002 regex filters agree with RegExp.test (property)', () => {
    const name = fc.stringMatching(/^[A-Za-z0-9._-]{0,20}$/);
    fc.assert(
      fc.property(fc.constantFrom('^ORD', '\\.edi$', '[0-9]{3}', 'x|y'), name, (pattern, n) => {
        expect(createNameFilter({ kind: 'regex', pattern })(n)).toBe(
          new RegExp(pattern, 'u').test(n),
        );
      }),
    );
    expect(createNameFilter(undefined)('anything')).toBe(true);
  });
});
