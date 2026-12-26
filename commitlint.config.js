// Commit rules from AGENTS.md: Conventional Commits, `type(scope): summary`,
// imperative, lower case, no final period, header at most 72 characters.

// CR-045: Dependabot cannot shorten its headers (a long package name and two versions can pass
// 72 characters), so its update commits are skipped. Both must hold: a `chore(deps)`,
// `chore(deps-dev)` or `ci(deps)` bump header, and Dependabot's sign-off trailer. The
// attribution check still verifies the author is Dependabot's exact GitHub App identity.
// In a PR, CI sets SPUR_PR_AUTHOR to the PR author's login; the skip then also needs that
// login to be `dependabot[bot]`, so a human PR cannot forge the header and trailer.
const DEPENDABOT_HEADER = /^(?:chore\(deps(?:-dev)?\)|ci\(deps\)): bump /;
const DEPENDABOT_SIGN_OFF = /^Signed-off-by: dependabot\[bot\] <support@github\.com>$/m;

/** @param {string} message */
export const isDependabotCommit = (message) => {
  const prAuthor = process.env.SPUR_PR_AUTHOR;
  if (prAuthor !== undefined && prAuthor !== 'dependabot[bot]') return false;
  return DEPENDABOT_HEADER.test(message) && DEPENDABOT_SIGN_OFF.test(message);
};

/** @type {import('@commitlint/types').UserConfig} */
export default {
  extends: ['@commitlint/config-conventional'],
  ignores: [isDependabotCommit],
  rules: {
    'type-enum': [
      2,
      'always',
      [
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
      ],
    ],
    'header-max-length': [2, 'always', 72],
    'subject-case': [2, 'never', ['sentence-case', 'start-case', 'pascal-case', 'upper-case']],
    'subject-full-stop': [2, 'never', '.'],
    'subject-empty': [2, 'never'],
    'type-empty': [2, 'never'],
  },
};
