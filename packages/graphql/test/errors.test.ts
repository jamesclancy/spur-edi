import { SpurError } from '@spur/domain';
import { GraphQLError, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import { apiCodeOf, GENERIC_MESSAGE, maskError, unauthenticated } from '../src/errors.ts';
import { schema } from '../src/schema/index.ts';
import { run } from './helpers.ts';

/** What graphql-js hands Yoga when a resolver throws `thrown`. */
const fromResolver = (thrown: unknown) =>
  new GraphQLError(thrown instanceof Error ? thrown.message : 'x', {
    path: ['partner'],
    originalError: thrown as Error,
  });

describe('REQ-API-004 error mapping (Q-075)', () => {
  it('REQ-API-004 SpurError NOT_FOUND yields extensions.code NOT_FOUND', () => {
    const masked = maskError(fromResolver(new SpurError('NOT_FOUND', 'Partner not found')));
    expect(masked.extensions.code).toBe('NOT_FOUND');
    expect(masked.message).toBe('Partner not found');
    expect(masked.path).toEqual(['partner']);
  });

  it.each(['CONFLICT', 'ILLEGAL_TRANSITION'] as const)('REQ-API-004 %s maps to CONFLICT', (c) => {
    expect(maskError(fromResolver(new SpurError(c, 'Changed meanwhile'))).extensions.code).toBe(
      'CONFLICT',
    );
  });

  it('REQ-API-004 every other catalogue code is INTERNAL with a generic message', () => {
    const masked = maskError(fromResolver(new SpurError('MAPPING_ERROR', 'secret detail')));
    expect(masked.toJSON()).toEqual({
      message: GENERIC_MESSAGE,
      path: ['partner'],
      extensions: { code: 'INTERNAL' },
    });
    expect(apiCodeOf('CONFIG_INVALID')).toBe('INTERNAL');
  });

  it('REQ-API-004 an unexpected Error yields INTERNAL with no message or stack', () => {
    const masked = maskError(fromResolver(new Error('db password is hunter2')));
    const json = JSON.stringify(masked.toJSON());
    expect(masked.extensions.code).toBe('INTERNAL');
    expect(json).not.toContain('hunter2');
    expect(json).not.toMatch(/stack|at .*\.ts/);
    expect(maskError(new TypeError('boom')).extensions.code).toBe('INTERNAL');
  });

  it('REQ-API-004 API errors and validation errors pass unchanged', () => {
    expect(maskError(fromResolver(unauthenticated())).extensions.code).toBe('UNAUTHENTICATED');
    const [invalid] = validate(schema, parse('{ nope }'));
    expect(maskError(invalid)).toBe(invalid);
  });

  it('REQ-API-004 mutation input validation still returns UserError with field, code, message', async () => {
    const result = await run(
      'mutation { upsertPartner(input: { code: "", name: "X" }) { partner { id } errors { field code message } } }',
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.upsertPartner.errors).toEqual([
      { field: ['input', 'code'], code: 'CONFIG_INVALID', message: 'Must not be empty' },
    ]);
  });
});
