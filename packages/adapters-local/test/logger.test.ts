import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { errorSummary } from '../src/index.ts';

describe('REQ-CON-008 log-safe error summaries', () => {
  it('REQ-CON-008 keeps the name and code and drops the message', () => {
    expect(errorSummary(new SpurError('NOT_FOUND', 'payload ISA*00*secret'))).toEqual({
      name: 'SpurError',
      code: 'NOT_FOUND',
    });
    expect(errorSummary(new TypeError('payload ISA*00*secret'))).toEqual({ name: 'TypeError' });
    expect(errorSummary('payload ISA*00*secret')).toEqual({ name: 'string' });
    expect(JSON.stringify(errorSummary(new Error('payload ISA*00*secret')))).not.toContain('ISA');
  });
});
