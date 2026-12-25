import { describe, expect, it } from 'vitest';
import {
  hasIllegalFilenameCharacters,
  isRemoteFilename,
  MAX_REMOTE_FILENAME_LENGTH,
} from '../src/index.ts';

describe('remote filename rule', () => {
  it('REQ-CH-001 CR-030 accepts a plain name up to 255 characters', () => {
    expect(isRemoteFilename('ORD_000000123.edi')).toBe(true);
    expect(isRemoteFilename('orders 1223.csv')).toBe(true);
    expect(isRemoteFilename('.hidden')).toBe(true);
    expect(isRemoteFilename('a'.repeat(MAX_REMOTE_FILENAME_LENGTH))).toBe(true);
  });

  it('REQ-CH-001 CR-030 refuses empty, dot, too long and illegal names', () => {
    for (const name of [
      '',
      '.',
      '..',
      'a'.repeat(MAX_REMOTE_FILENAME_LENGTH + 1),
      'a/b',
      'a\\b',
      'c:d',
      'x*',
      'x?',
      'x"',
      '<x>',
      'x|y',
      'x\u0000',
      'x\n',
      'x\u007f',
    ]) {
      expect(isRemoteFilename(name), JSON.stringify(name)).toBe(false);
    }
  });

  it('REQ-CH-001 hasIllegalFilenameCharacters checks characters only', () => {
    expect(hasIllegalFilenameCharacters('')).toBe(false);
    expect(hasIllegalFilenameCharacters('..')).toBe(false);
    expect(hasIllegalFilenameCharacters('a/b')).toBe(true);
    expect(hasIllegalFilenameCharacters('tab\there')).toBe(true);
  });
});
