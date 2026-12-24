import { describe, expect, it } from 'vitest';
import {
  ERROR_CATALOGUE,
  ERROR_CODES,
  type ErrorCode,
  isErrorCode,
  isSpurError,
  SpurError,
  serializeSpurError,
} from '../src/errors.ts';
import { MAX_SIDE_EFFECT_ITEMS } from '../src/index.ts';

/** The section 8 "Error codes" list, in spec order (includes the Q-008 additions). */
const SECTION_8_CODES = [
  'PARSE_SYNTAX',
  'PARSE_STRUCTURE',
  'FIELD_INVALID',
  'ENVELOPE_INVALID',
  'PARTNER_UNKNOWN',
  'NO_TRANSLATION',
  'AMBIGUOUS_TRANSLATION',
  'MAPPING_ERROR',
  'MAPPING_TIMEOUT',
  'MAPPING_MEMORY',
  'MAPPING_LIMIT',
  'MAPPING_FAILED',
  'SERIALIZE_INVALID',
  'NO_OUTBOUND_LEG',
  'CHANNEL_AUTH',
  'CHANNEL_UNREACHABLE',
  'CHANNEL_REJECTED',
  'DUPLICATE_FILE',
  'DUPLICATE_CONTROL_NUMBER',
  'FILE_TOO_LARGE',
  'ACK_REJECTED',
  'ACK_OVERDUE',
  'FIELD_MISSING',
  'CONFIG_INVALID',
  'GRAMMAR_INVALID',
  'ILLEGAL_TRANSITION',
  'NOT_FOUND',
  'CONFLICT',
  'INTERNAL',
  'PAYLOAD_MISMATCH',
];

/** CR-027: the mapping test bench usage warnings, after the section 8 codes. */
const CR_027_CODES = ['USAGE_REQUIRED_NOT_SET', 'USAGE_NOT_USED_READ'];

describe('error catalogue', () => {
  it('REQ-ENG-007 contains exactly the section 8 codes', () => {
    expect([...ERROR_CODES].sort()).toEqual([...SECTION_8_CODES, ...CR_027_CODES].sort());
    expect(ERROR_CODES).toEqual([...SECTION_8_CODES, ...CR_027_CODES]);
  });

  it.each(CR_027_CODES)('CR-027 REQ-SCR-011 %s is a non-retryable warning', (code) => {
    const entry = ERROR_CATALOGUE[code as ErrorCode];
    expect(entry).toMatchObject({ severity: 'warning', retryable: false });
    expect(entry.help.trim().length).toBeGreaterThan(10);
  });

  it.each(SECTION_8_CODES)(
    'REQ-ENG-007 %s has a severity, a retryable flag and help text',
    (code) => {
      const entry = ERROR_CATALOGUE[code as ErrorCode];
      expect(['error', 'warning']).toContain(entry.severity);
      expect(typeof entry.retryable).toBe('boolean');
      expect(entry.help.trim().length).toBeGreaterThan(10);
    },
  );

  it('REQ-SCR-003 Q-271 AC6 MAPPING_LIMIT is a non-retryable error naming the four limits (Q-228)', () => {
    const entry = ERROR_CATALOGUE.MAPPING_LIMIT;
    expect(entry.severity).toBe('error');
    expect(entry.retryable).toBe(false);
    expect(entry.help).toMatch(/output documents/);
    expect(entry.help).toMatch(/chain depth/);
    expect(entry.help).toMatch(/state writes/);
    expect(entry.help).toMatch(/side-effect items/);
  });

  it('REQ-ENG-005 Q-271 one document commits at most 100 side-effect items', () => {
    expect(MAX_SIDE_EFFECT_ITEMS).toBe(100);
  });

  it('REQ-ENG-005 REQ-ENG-007 Q-272 Q-304 AC11 PAYLOAD_MISMATCH is a non-retryable error that says to reprocess', () => {
    expect(ERROR_CATALOGUE.PAYLOAD_MISMATCH).toEqual({
      severity: 'error',
      retryable: false,
      help: 'A re-run of this stage produced other bytes than the object an earlier run stored, for example after a crash of a mapping that reads its own state, or after a configuration change. Reprocess the file.',
    });
    expect(new SpurError('PAYLOAD_MISMATCH', 'x').retryable).toBe(false);
  });

  it('REQ-ENG-007 isErrorCode accepts catalogue codes only', () => {
    expect(isErrorCode('INTERNAL')).toBe(true);
    expect(isErrorCode('NOPE')).toBe(false);
    expect(isErrorCode('toString')).toBe(false);
    expect(isErrorCode(42)).toBe(false);
  });
});

describe('SpurError', () => {
  it('REQ-CON-004 carries code, safe message, details, cause and catalogue metadata', () => {
    const cause = new Error('socket closed');
    const error = new SpurError('CHANNEL_UNREACHABLE', 'SFTP host did not answer', {
      details: { channelId: 'abc' },
      cause,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SpurError');
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(error.details).toEqual({ channelId: 'abc' });
    expect(error.cause).toBe(cause);
    expect(error.severity).toBe('error');
    expect(error.retryable).toBe(true);
    expect(error.help).toBe(ERROR_CATALOGUE.CHANNEL_UNREACHABLE.help);
    expect(isSpurError(error)).toBe(true);
    expect(isSpurError(cause)).toBe(false);
    expect(isSpurError({ code: 'INTERNAL' })).toBe(false);
  });

  it('REQ-CON-004 allows a severity override per occurrence', () => {
    const error = new SpurError('DUPLICATE_CONTROL_NUMBER', 'Repeat', { severity: 'warning' });
    expect(error.severity).toBe('warning');
    expect(new SpurError('DUPLICATE_FILE', 'Repeat').severity).toBe('warning');
  });

  it('REQ-CON-004 serializes to code, message and details without stack or cause in production mode', () => {
    const error = new SpurError('NOT_FOUND', 'Partner not found', {
      details: { partnerId: 'p1' },
      cause: new Error('inner'),
    });
    expect(error.stack).toBeDefined();
    const json = JSON.parse(JSON.stringify(error));
    expect(json).toEqual({
      code: 'NOT_FOUND',
      message: 'Partner not found',
      details: { partnerId: 'p1' },
    });
    expect(serializeSpurError(error, 'production')).toEqual(json);
    expect(Object.keys(error.toJSON()).sort()).toEqual(['code', 'details', 'message']);
  });

  it('REQ-CON-004 omits details when there are none', () => {
    expect(new SpurError('INTERNAL', 'Boom').toJSON()).toEqual({
      code: 'INTERNAL',
      message: 'Boom',
    });
  });

  it('REQ-CON-004 development mode adds stack and cause', () => {
    const inner = new SpurError('CONFLICT', 'Version moved');
    const outer = new SpurError('INTERNAL', 'Commit failed', { cause: inner });
    const dev = serializeSpurError(outer, 'development');
    expect(dev.stack).toContain('SpurError');
    expect(dev.cause).toEqual({ code: 'CONFLICT', message: 'Version moved', stack: inner.stack });
    expect(
      serializeSpurError(
        new SpurError('INTERNAL', 'x', { cause: new TypeError('t') }),
        'development',
      ).cause,
    ).toEqual({ name: 'TypeError', message: 't' });
    expect(
      serializeSpurError(new SpurError('INTERNAL', 'x', { cause: 'plain' }), 'development').cause,
    ).toBe('plain');
  });

  it('REQ-CON-004 rejects codes outside the catalogue at type level and at run time', () => {
    // @ts-expect-error: 'NOT_A_CODE' is not an ErrorCode, so this must not compile.
    expect(() => new SpurError('NOT_A_CODE', 'x')).toThrow(TypeError);
  });
});
