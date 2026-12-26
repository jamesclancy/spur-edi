import lint from '@commitlint/lint';
import load from '@commitlint/load';
import { beforeAll, describe, expect, it } from 'vitest';
import { repoRoot } from './helpers.ts';

type Loaded = Awaited<ReturnType<typeof load>>;
let config: Loaded;

const check = async (message: string) => {
  const result = await lint(message, config.rules, {
    ...(config.ignores ? { ignores: config.ignores } : {}),
    ...(config.parserPreset?.parserOpts ? { parserOpts: config.parserPreset.parserOpts } : {}),
  });
  return { valid: result.valid, errors: result.errors.map((e) => e.name) };
};

beforeAll(async () => {
  config = await load({}, { cwd: repoRoot });
});

describe('commitlint config', () => {
  it('REQ-CON-009 commitlint rejects "Fix stuff."', async () => {
    const result = await check('Fix stuff.');
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('type-empty');
  });

  it('REQ-CON-009 commitlint rejects an upper-case subject', async () => {
    const result = await check('feat(engine): Add thing');
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('subject-case');
  });

  it('REQ-CON-009 commitlint rejects a header over 72 characters', async () => {
    const header = `feat(engine): ${'a'.repeat(59)}`;
    expect(header).toHaveLength(73);
    const result = await check(header);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('header-max-length');
  });

  it('REQ-CON-009 commitlint accepts a header of exactly 72 characters', async () => {
    const header = `feat(engine): ${'a'.repeat(58)}`;
    expect(header).toHaveLength(72);
    expect((await check(header)).valid).toBe(true);
  });

  it('REQ-CON-009 commitlint rejects an unknown type', async () => {
    const result = await check('feature(engine): add thing');
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('type-enum');
  });

  it('REQ-CON-009 commitlint rejects a final period', async () => {
    const result = await check('feat(engine): add thing.');
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('subject-full-stop');
  });

  it.each([
    'feat(engine): add merge batch flush',
    'chore: move fixtures into test-fixtures',
    'feat(engine): add translate job (WP-305)',
    'feat(api)!: drop legacy filter\n\nBREAKING CHANGE: the filter argument is gone\nRefs: WP-301',
  ])('REQ-CON-009 commitlint accepts %j', async (message) => {
    expect(await check(message)).toEqual({ valid: true, errors: [] });
  });

  it('REQ-CON-009 commitlint allows exactly the AGENTS.md types', () => {
    const rule = config.rules['type-enum'];
    expect(rule?.[2]).toEqual([
      'build',
      'chore',
      'ci',
      'docs',
      'feat',
      'fix',
      'perf',
      'refactor',
      'revert',
      'style',
      'test',
    ]);
  });

  describe('CR-044 Dependabot commits', () => {
    const longHeader =
      'chore(deps): bump node from 24.24.0-alpine3.25 to 24.25.0-alpine3.25 in /tools/partner-simulator';
    const signOff = 'Signed-off-by: dependabot[bot] <support@github.com>';

    it.each([
      `${longHeader}\n\nBumps node.\n\n${signOff}`,
      `chore(deps-dev): bump @microsoft/api-extractor-model-x from 7.56.1000 to 7.57.0000\n\n${signOff}`,
      `ci(deps): bump actions/checkout from 7.0.1 to 8.0.0 in the actions-minor-patch group xx\n\n${signOff}`,
    ])('CR-044 commitlint skips a Dependabot update commit: %s', async (message) => {
      expect((await check(message)).valid).toBe(true);
    });

    it('CR-044 commitlint still checks a long deps header without the Dependabot sign-off', async () => {
      const result = await check(longHeader);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('header-max-length');
    });

    it('CR-044 commitlint still checks a signed-off commit whose header is not a deps bump', async () => {
      const result = await check(`feat(engine): ${'a'.repeat(70)}\n\n${signOff}`);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('header-max-length');
    });

    it('CR-044 commitlint still checks a deps bump with a lookalike sign-off', async () => {
      const result = await check(
        `${longHeader}\n\nSigned-off-by: dependabot[bot]x <support@github.com>`,
      );
      expect(result.valid).toBe(false);
    });
  });
});
