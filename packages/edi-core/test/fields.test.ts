import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  getField,
  MAX_FIELD_REPEAT,
  type Node,
  parseFieldAddress,
  setField,
} from '../src/index.ts';

const node = (f: Node['f']): Node => ({ rec: 'R', f });

describe('section-9 field addresses read values (AC5)', () => {
  const n = node({
    '1004': 'PO-1',
    '3036': ['A', 'B'],
    C002: { '1001': '220' },
    C516: { '5025': '79', '5004': '10' },
    'C516[2]': { '5025': '86' },
  });

  it.each<[string, string | null]>([
    ['1004', 'PO-1'],
    ['1004[1]', 'PO-1'],
    ['1004[2]', null],
    ['3036', 'A'],
    ['3036[2]', 'B'],
    ['3036[3]', null],
    ['C002.1001', '220'],
    ['C002.1000', null],
    ['C516[1].5025', '79'],
    ['C516.5025', '79'],
    ['C516[2].5025', '86'],
    ['C516[3].5025', null],
    ['C002', null],
    ['1004.1', null],
    ['9999', null],
    ['9999.1', null],
    ['constructor', null],
    ['C002.constructor', null],
  ])('section-9 field addresses getField %s', (address, expected) => {
    expect(getField(n, address)).toBe(expected);
  });

  it('section-9 field addresses getField accepts a parsed address', () => {
    expect(getField(n, parseFieldAddress('C516[2].5025'))).toBe('86');
  });
});

describe('section-9 field addresses write values (AC5)', () => {
  it('section-9 field addresses setField 1004 writes and replaces a simple value', () => {
    const n = node({});
    setField(n, '1004', 'A');
    expect(n.f).toEqual({ '1004': 'A' });
    setField(n, '1004', 'B');
    expect(n.f).toEqual({ '1004': 'B' });
    setField(n, '1004', null);
    expect(n.f).toEqual({});
    setField(n, '1004', null);
    expect(n.f).toEqual({});
  });

  it('section-9 field addresses setField 1004[n] writes repeats as a list', () => {
    const n = node({ '1004': 'A' });
    setField(n, '1004[3]', 'C');
    expect(n.f).toEqual({ '1004': ['A', '', 'C'] });
    setField(n, '1004[2]', 'B');
    expect(n.f).toEqual({ '1004': ['A', 'B', 'C'] });
    setField(n, '1004[2]', null);
    expect(n.f).toEqual({ '1004': ['A', '', 'C'] });
    setField(n, '1004[3]', null);
    expect(n.f).toEqual({ '1004': ['A'] });
    setField(n, '1004[5]', null);
    expect(n.f).toEqual({ '1004': ['A'] });
    setField(n, '1004', 'Z');
    expect(n.f).toEqual({ '1004': ['Z'] });
    setField(n, '1004', null);
    expect(n.f).toEqual({});
    setField(n, '7[2]', 'x');
    expect(n.f).toEqual({ '7': ['', 'x'] });
  });

  it('section-9 field addresses setField C002.1001 writes composite sub-fields', () => {
    const n = node({});
    setField(n, 'C002.1001', '220');
    setField(n, 'C002.1000', 'Order');
    expect(n.f).toEqual({ C002: { '1001': '220', '1000': 'Order' } });
    expect(getField(n, 'C002.1001')).toBe('220');
    setField(n, 'C002.1000', null);
    expect(n.f).toEqual({ C002: { '1001': '220' } });
    setField(n, 'C002.1001', null);
    expect(n.f).toEqual({});
    setField(n, 'C002.1001', null);
    expect(n.f).toEqual({});
  });

  it('section-9 field addresses setField C516[n].5025 stores repetition 1 bare and n >= 2 as C516[n] (SPEC-Q-079)', () => {
    const n = node({});
    setField(n, 'C516[1].5025', '79');
    setField(n, 'C516[2].5025', '86');
    expect(n.f).toEqual({ C516: { '5025': '79' }, 'C516[2]': { '5025': '86' } });
    expect(getField(n, 'C516[2].5025')).toBe('86');
    expect(getField(n, 'C516.5025')).toBe('79');
  });

  it('section-9 field addresses setField refuses to change a field shape', () => {
    const n = node({ '1004': 'A', C002: { '1001': '220' } });
    expect(() => setField(n, '1004.1', 'x')).toThrow(SpurError);
    expect(() => setField(n, 'C002', 'x')).toThrow(/not a simple field/);
    expect(() => setField(n, 'C002[2]', null)).toThrow(SpurError);
    expect(n.f).toEqual({ '1004': 'A', C002: { '1001': '220' } });
  });

  it('section-9 field addresses setField caps repeats', () => {
    const n = node({});
    expect(() => setField(n, `1004[${MAX_FIELD_REPEAT + 1}]`, 'x')).toThrow(SpurError);
    setField(n, `1004[${MAX_FIELD_REPEAT}]`, 'x');
    expect(getField(n, `1004[${MAX_FIELD_REPEAT}]`)).toBe('x');
  });

  it('section-9 field addresses reject invalid addresses with MAPPING_ERROR', () => {
    expect(() => getField(node({}), 'C002.')).toThrow(
      expect.objectContaining({ code: 'MAPPING_ERROR' }),
    );
  });
});

describe('section-9 field addresses reject reserved names (SPEC-Q-079)', () => {
  it.each(['__proto__', '__proto__.x', 'C1.__proto__'])(
    'section-9 field addresses setField(%s) throws MAPPING_ERROR and changes nothing',
    (address) => {
      const n = node({});
      expect(() => setField(n, address, 'v')).toThrow(
        expect.objectContaining({ code: 'MAPPING_ERROR' }),
      );
      expect(Object.getPrototypeOf(n.f)).toBe(Object.prototype);
      expect(n.f).toEqual({});
      expect(() => getField(n, address)).toThrow(SpurError);
    },
  );
});
