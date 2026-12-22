import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { compileMapping } from '../../src/compile.ts';

async function rejection(input: unknown): Promise<SpurError> {
  const error = await compileMapping(input).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SpurError);
  return error as SpurError;
}

describe('AC9 input validation', () => {
  it('REQ-CON-003 REQ-CON-004 rejects a missing entry with CONFIG_INVALID naming the field', async () => {
    const error = await rejection({});
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toContain('entry');
    expect(error.details).toEqual({ issues: [expect.objectContaining({ path: 'entry' })] });
  });

  it('REQ-CON-003 REQ-CON-004 rejects a non-string source with CONFIG_INVALID naming the field', async () => {
    const error = await rejection({ entry: { path: 'm.ts', source: 42 } });
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toContain('entry.source');
  });

  it('REQ-CON-003 REQ-CON-004 rejects a libModules key not starting with @lib/', async () => {
    const error = await rejection({
      entry: { path: 'm.ts', source: '' },
      libModules: { lodash: 'export default 1;' },
    });
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toContain('libModules');
  });

  for (const key of [
    '@lib/',
    '@lib/../x',
    '@lib/./x',
    '@lib//x',
    '@lib/a/../../x',
    '@lib/.hidden',
  ]) {
    it(`REQ-CON-003 rejects the unsafe libModules key ${key}`, async () => {
      const error = await rejection({
        entry: { path: 'm.ts', source: '' },
        libModules: { [key]: 'export default 1;' },
      });
      expect(error.code).toBe('CONFIG_INVALID');
      expect(error.message).toContain('libModules');
    });
  }

  it('REQ-CON-003 accepts nested lib keys with dots inside a segment', async () => {
    await expect(
      compileMapping({
        entry: { path: 'm.ts', source: "import x from '@lib/dates/v1.2';\nexport default x;\n" },
        libModules: { '@lib/dates/v1.2': 'export default 1;\n' },
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('REQ-CON-003 rejects an empty entry path and unknown fields', async () => {
    expect((await rejection({ entry: { path: '', source: '' } })).message).toContain('entry.path');
    expect((await rejection({ entry: { path: 'm.ts', source: '' }, extra: 1 })).code).toBe(
      'CONFIG_INVALID',
    );
  });

  it('REQ-CON-003 rejects a non-object input', async () => {
    expect((await rejection(null)).message).toContain('(input)');
  });
});
