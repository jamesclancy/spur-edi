import * as fc from 'fast-check';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  Decimal,
  type DecimalMark,
  type EdiDecimal,
  type EdiInteger,
  formatN,
  formatNumeric,
  formatR,
  MAX_NUMERIC_DIGITS,
  parseN,
  parseNumeric,
  parseR,
} from '../src/index.ts';

const fieldInvalid = expect.objectContaining({ code: 'FIELD_INVALID' });

describe('N fields with implied decimals (WP-103 AC5)', () => {
  it('REQ-GRM-010 N with decimals 2 reads 12345 as 123.45 and formats it back', () => {
    const value = parseN('12345', { decimals: 2 });
    expect(value.equals(new Decimal('123.45'))).toBe(true);
    expect(formatN(new Decimal('123.45'), { decimals: 2 })).toBe('12345');
  });

  it('REQ-GRM-010 N reads short values, signs and zero decimals', () => {
    expect(parseN('5', { decimals: 2 }).toString()).toBe('0.05');
    expect(parseN('-150', { decimals: 2 }).toString()).toBe('-1.5');
    expect(parseN('+7').toString()).toBe('7');
    expect(parseN('007').toString()).toBe('7');
  });

  it('REQ-GRM-010 N formats with leading zeros up to min, a leading minus and no negative zero', () => {
    expect(formatN('1.5', { decimals: 2, min: 6 })).toBe('000150');
    expect(formatN('-1.5', { decimals: 2, min: 6 })).toBe('-000150');
    expect(formatN(new Decimal('-0'), { decimals: 1 })).toBe('0');
    expect(formatN('42')).toBe('42');
  });

  it('REQ-GRM-010 N refuses to round or overflow instead of writing a wrong value', () => {
    expect(() => formatN('1.234', { decimals: 2 })).toThrow(fieldInvalid);
    expect(() => formatN('12345', { max: 4 })).toThrow(fieldInvalid);
    expect(() => formatN('Infinity')).toThrow(fieldInvalid);
    expect(() => formatN(new Decimal(Number.NaN))).toThrow(fieldInvalid);
  });

  it('REQ-GRM-010 non-numeric N input fails with FIELD_INVALID', () => {
    for (const bad of ['', '12.5', '1 2', 'abc', '--1', '1e3', '١٢']) {
      expect(() => parseN(bad, { decimals: 2 })).toThrow(fieldInvalid);
    }
  });

  it('REQ-GRM-010 FIELD_INVALID messages never carry the value', () => {
    expect(() => parseN('SECRET')).toThrow(expect.not.objectContaining({ message: /SECRET/ }));
  });

  it('REQ-GRM-010 invalid decimals in the grammar are GRAMMAR_INVALID', () => {
    expect(() => parseN('1', { decimals: -1 })).toThrow(
      expect.objectContaining({ code: 'GRAMMAR_INVALID' }),
    );
    expect(() => formatR('1', { decimals: 1.5 })).toThrow(
      expect.objectContaining({ code: 'GRAMMAR_INVALID' }),
    );
  });
});

describe('R fields with the decimal mark (WP-103 AC5)', () => {
  it('REQ-GRM-010 R with decimal mark "," reads 1234,5 and formats with ","', () => {
    const value = parseR('1234,5', { decimalMark: ',' });
    expect(value.equals(new Decimal('1234.5'))).toBe(true);
    expect(formatR(value, { decimalMark: ',' })).toBe('1234,5');
  });

  it('REQ-GRM-010 R reads an optional sign and short forms', () => {
    expect(parseR('-12.50').toString()).toBe('-12.5');
    expect(parseR('+3').toString()).toBe('3');
    expect(parseR('.5').toString()).toBe('0.5');
    expect(parseR('5.').toString()).toBe('5');
    expect(parseR(',25', { decimalMark: ',' }).toString()).toBe('0.25');
  });

  it('REQ-GRM-010 R formats fixed decimals, min digits and signs', () => {
    expect(formatR('3.1', { decimals: 3 })).toBe('3.100');
    expect(formatR('3.1', { decimals: 3, decimalMark: ',', min: 6 })).toBe('003,100');
    expect(formatR('-0.5')).toBe('-0.5');
    expect(formatR(new Decimal('-0'))).toBe('0');
    expect(formatR('1e-7')).toBe('0.0000001');
    expect(formatR('12', { min: 4 })).toBe('0012');
  });

  it('REQ-GRM-010 R refuses to round or overflow', () => {
    expect(() => formatR('1.25', { decimals: 1 })).toThrow(fieldInvalid);
    expect(() => formatR('123.45', { max: 4 })).toThrow(fieldInvalid);
  });

  it('REQ-GRM-010 non-numeric R input fails with FIELD_INVALID, including the wrong decimal mark', () => {
    for (const bad of ['', '1.2.3', 'abc', '1,5', '.', '-', '1e3', ' 1']) {
      expect(() => parseR(bad)).toThrow(fieldInvalid);
    }
    expect(() => parseR('1.5', { decimalMark: ',' })).toThrow(fieldInvalid);
    expect(() => formatR('twelve')).toThrow(fieldInvalid);
  });

  it('REQ-GRM-010 hex, binary and octal strings are FIELD_INVALID when formatting, not converted', () => {
    for (const bad of ['0x10', '0X10', '0b101', '0B101', '0o17', '0O17', '-0x10', '0x1.8p1']) {
      expect(() => formatN(bad)).toThrow(fieldInvalid);
      expect(() => formatR(bad)).toThrow(fieldInvalid);
      expect(() => formatNumeric('N', bad)).toThrow(fieldInvalid);
      expect(() => formatNumeric('R', bad)).toThrow(fieldInvalid);
    }
  });

  it('REQ-GRM-010 formatting accepts only plain decimal strings, with an optional exponent', () => {
    for (const bad of [' 1', '1 ', '1_000', '+-1', 'e5', '1e', '.', '-', 'NaN', '-Infinity']) {
      expect(() => formatR(bad)).toThrow(fieldInvalid);
    }
    expect(formatR('+1.50')).toBe('1.5');
    expect(formatR('-.5')).toBe('-0.5');
    expect(formatR('5.')).toBe('5');
    expect(formatN('1.5E+2')).toBe('150');
    expect(() => formatR('1e9000000000000001')).toThrow(fieldInvalid);
  });

  it('REQ-GRM-010 parseNumeric and formatNumeric dispatch on the field type', () => {
    expect(parseNumeric('N', '150', { decimals: 2 }).toString()).toBe('1.5');
    expect(parseNumeric('R', '1,5', { decimalMark: ',' }).toString()).toBe('1.5');
    expect(formatNumeric('N', '1.5', { decimals: 2 })).toBe('150');
    expect(formatNumeric('R', '1.5', { decimalMark: ',' })).toBe('1,5');
  });
});

describe('exact decimal arithmetic (WP-103 AC5)', () => {
  it('REQ-CON-005 0.1 + 0.2 is exactly 0.3', () => {
    const sum = parseR('0.1').plus(parseR('0.2'));
    expect(formatR(sum)).toBe('0.3');
    expect(sum.equals(new Decimal('0.3'))).toBe(true);
  });

  it('REQ-CON-005 large quantities keep every digit', () => {
    const big = parseN('123456789012345678901234567890', { decimals: 4 });
    expect(formatN(big.times(3), { decimals: 4 })).toBe('370370367037037036703703703670');
    expect(formatR(parseR('0.000000000000000000000001').plus(1))).toBe(
      '1.000000000000000000000001',
    );
  });

  const decimalWith = (places: number) =>
    fc
      .tuple(
        fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }),
        fc.integer({ min: 0, max: places }),
      )
      .map(([units, scale]) => new Decimal(units.toString()).div(new Decimal(10).pow(scale)));

  it('REQ-GRM-010 property: any Decimal with at most `decimals` places round-trips through N', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 6 }).chain((d) => fc.tuple(fc.constant(d), decimalWith(d))),
        fc.integer({ min: 0, max: 40 }),
        ([d, value], min) => {
          const spec = { decimals: d, min };
          expect(parseN(formatN(value, spec), spec).equals(value)).toBe(true);
        },
      ),
    );
  });

  it('REQ-GRM-010 property: any Decimal with at most `decimals` places round-trips through R', () => {
    const mark = fc.constantFrom<DecimalMark>('.', ',');
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 6 }).chain((d) => fc.tuple(fc.constant(d), decimalWith(d))),
        mark,
        fc.boolean(),
        ([d, value], decimalMark, fixed) => {
          const spec = fixed ? { decimals: d, decimalMark } : { decimalMark };
          expect(parseR(formatR(value, spec), spec).equals(value)).toBe(true);
        },
      ),
    );
  });
});

describe('bounded, never-rounding number conversion (WP-103 AC5)', () => {
  const huge = '1e600000000';
  const tiny = '1e-600000000';

  it('REQ-GRM-010 a huge exponent is FIELD_INVALID before any digit is built, not out of memory', () => {
    const start = performance.now();
    expect(() => formatN(huge, { max: 15 })).toThrow(fieldInvalid);
    expect(() => formatN(huge)).toThrow(fieldInvalid);
    expect(() => formatN(new Decimal(huge), { decimals: 2 })).toThrow(fieldInvalid);
    expect(() => formatN(tiny, { decimals: 2 })).toThrow(fieldInvalid);
    expect(() => formatR(huge, { max: 15 })).toThrow(fieldInvalid);
    expect(() => formatR(huge)).toThrow(fieldInvalid);
    expect(() => formatR(new Decimal(tiny))).toThrow(fieldInvalid);
    expect(() => formatNumeric('N', huge)).toThrow(fieldInvalid);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('REQ-CON-005 formatN never rounds: a value past the digit limit is FIELD_INVALID, not truncated', () => {
    const value = `1${'0'.repeat(1000)}.01`;
    expect(() => formatN(value, { decimals: 2 })).toThrow(fieldInvalid);
    expect(() => formatN(new Decimal(value), { decimals: 2 })).toThrow(fieldInvalid);
    expect(() => formatR(value)).toThrow(fieldInvalid);
    expect(() => formatR(value, { decimals: 2 })).toThrow(fieldInvalid);
  });

  it(`REQ-CON-005 ${MAX_NUMERIC_DIGITS} digits are written exactly and one more is FIELD_INVALID`, () => {
    expect(MAX_NUMERIC_DIGITS).toBeLessThan(Decimal.precision);
    const most = '9'.repeat(MAX_NUMERIC_DIGITS);
    const withPoint = `${most.slice(1)}.9`;
    expect(formatN(most)).toBe(most);
    expect(formatN(withPoint, { decimals: 1 })).toBe(most);
    expect(formatN(`-${withPoint}`, { decimals: 1 })).toBe(`-${most}`);
    expect(formatR(withPoint)).toBe(withPoint);
    expect(formatR(withPoint, { decimals: 1 })).toBe(withPoint);
    expect(formatN('-0.00', { decimals: 2, min: 3 })).toBe('000');
    expect(formatN('0.05', { decimals: 2, max: 1 })).toBe('5');
    expect(formatR('0.05', { max: 3 })).toBe('0.05');
    expect(() => formatN(`${most}9`)).toThrow(fieldInvalid);
    expect(() => formatN(withPoint, { decimals: 2 })).toThrow(fieldInvalid);
    expect(() => formatR(`${withPoint}9`)).toThrow(fieldInvalid);
    expect(() => formatR(most, { decimals: 1 })).toThrow(fieldInvalid);
  });

  it(`REQ-CON-005 parsing more than ${MAX_NUMERIC_DIGITS} digits is FIELD_INVALID`, () => {
    const most = '1'.repeat(MAX_NUMERIC_DIGITS);
    expect(parseN(most, { decimals: 2 }).equals(new Decimal(`${most.slice(0, -2)}.11`))).toBe(true);
    expect(parseR(`${most.slice(1)}.1`).toFixed()).toBe(`${most.slice(1)}.1`);
    expect(() => parseN(`${most}1`)).toThrow(fieldInvalid);
    expect(() => parseR(`${most}.1`)).toThrow(fieldInvalid);
  });

  it(`REQ-GRM-010 min above ${MAX_NUMERIC_DIGITS} digits is GRAMMAR_INVALID, not a huge pad`, () => {
    const grammarInvalid = expect.objectContaining({ code: 'GRAMMAR_INVALID' });
    expect(() => formatN('1', { min: 600_000_000 })).toThrow(grammarInvalid);
    expect(() => formatR('1', { min: 600_000_000 })).toThrow(grammarInvalid);
  });
});

describe('bounded grammar decimals (WP-103 AC5, SPEC-Q-155)', () => {
  const grammarInvalid = expect.objectContaining({ code: 'GRAMMAR_INVALID' });

  it.each([1e8, 1e9, MAX_NUMERIC_DIGITS + 1])(
    `REQ-GRM-010 decimals %d above ${MAX_NUMERIC_DIGITS} is GRAMMAR_INVALID before any allocation`,
    (decimals) => {
      const start = performance.now();
      expect(() => parseN('1', { decimals })).toThrow(grammarInvalid);
      expect(() => parseR('1', { decimals })).toThrow(grammarInvalid);
      expect(() => parseNumeric('N', '1', { decimals })).toThrow(grammarInvalid);
      expect(() => formatN('1', { decimals })).toThrow(grammarInvalid);
      expect(() => formatN('0', { decimals })).toThrow(grammarInvalid);
      expect(() => formatR('1', { decimals })).toThrow(grammarInvalid);
      expect(() => formatNumeric('R', '1', { decimals })).toThrow(grammarInvalid);
      expect(performance.now() - start).toBeLessThan(1000);
    },
  );

  it('REQ-GRM-010 a huge decimals value never escapes as a raw RangeError', () => {
    for (const decimals of [1e9, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      for (const run of [
        () => parseN('1', { decimals }),
        () => formatN('1', { decimals }),
        () => formatR('1', { decimals }),
      ]) {
        let caught: unknown;
        try {
          run();
        } catch (error) {
          caught = error;
        }
        expect(caught).not.toBeInstanceOf(RangeError);
        expect(caught).toEqual(grammarInvalid);
      }
    }
  });

  it(`REQ-GRM-010 decimals of exactly ${MAX_NUMERIC_DIGITS} is accepted`, () => {
    const decimals = MAX_NUMERIC_DIGITS;
    expect(parseN('5', { decimals }).equals(new Decimal(`1e-${decimals}`).times(5))).toBe(true);
    expect(formatN('0', { decimals })).toBe('0');
    // Valid grammar, but 513 digits written: the per-value limit still applies.
    expect(() => formatR('0', { decimals })).toThrow(fieldInvalid);
  });
});

describe('EDI value brands (WP-103 AC6)', () => {
  it('REQ-CON-005 EdiInteger and EdiDecimal carry the __ediValue brand the arithmetic check matches', () => {
    // tools/repo-checks matches the brand by property name; a rename here would blind that check.
    expectTypeOf<EdiInteger>().toHaveProperty('__ediValue').toEqualTypeOf<'N'>();
    expectTypeOf<EdiDecimal>().toHaveProperty('__ediValue').toEqualTypeOf<'R'>();
    expect(formatN('1')).toBe('1');
  });
});
