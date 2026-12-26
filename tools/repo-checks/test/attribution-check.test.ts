import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type CommitInfo,
  checkCommit,
  checkCommitRange,
  checkText,
  parseGitLog,
} from '../src/attribution-check.ts';
import { readFixture } from './helpers.ts';

const human = {
  authorName: 'Ada Lovelace',
  authorEmail: '12345+ada@users.noreply.github.com',
  committerName: 'Ada Lovelace',
  committerEmail: '12345+ada@users.noreply.github.com',
};

const commit = (message: string, overrides: Partial<CommitInfo> = {}): CommitInfo => ({
  sha: 'abc1234',
  ...human,
  message,
  ...overrides,
});

describe('attribution-check', () => {
  it('REQ-CON-009 attribution-check passes a plain Conventional Commit', () => {
    expect(checkCommit(commit(readFixture('commits', 'plain.txt')))).toEqual([]);
  });

  it('REQ-CON-009 attribution-check fails a Co-authored-by trailer naming an AI assistant', () => {
    const problems = checkCommit(commit(readFixture('commits', 'ai-co-author.txt')));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Co-authored-by/);
  });

  it('REQ-CON-009 attribution-check fails a Copilot co-author trailer', () => {
    expect(checkCommit(commit(readFixture('commits', 'copilot-co-author.txt')))).toHaveLength(1);
  });

  it('REQ-CON-009 attribution-check fails a bot co-author trailer', () => {
    expect(checkCommit(commit(readFixture('commits', 'bot-co-author.txt')))).toHaveLength(1);
  });

  it('REQ-CON-009 attribution-check fails a "Generated with" AI attribution line', () => {
    const problems = checkCommit(commit(readFixture('commits', 'generated-with.txt')));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/attribution/);
  });

  it('REQ-CON-009 attribution-check passes a "Generated with" line naming a code generator', () => {
    expect(checkCommit(commit(readFixture('commits', 'generated-by-tool.txt')))).toEqual([]);
  });

  it('REQ-CON-009 attribution-check passes a human co-author', () => {
    expect(checkCommit(commit(readFixture('commits', 'human-co-author.txt')))).toEqual([]);
  });

  it.each([
    ['authorEmail', 'noreply@anthropic.com'],
    ['authorEmail', '41898282+github-actions[bot]@users.noreply.github.com'],
    ['committerEmail', 'renovate[bot]@users.noreply.github.com'],
    ['committerEmail', 'claude@example.com'],
    ['authorName', 'Claude'],
    ['committerName', 'dependabot[bot]'],
  ] as const)(
    'REQ-CON-009 attribution-check fails a bot or AI identity in %s (%s)',
    (field, value) => {
      expect(checkCommit(commit('feat: add thing', { [field]: value }))).toHaveLength(1);
    },
  );

  it.each([
    ['author', { authorName: 'Devin Cody', authorEmail: 'devin@example.com' }],
    ['committer', { committerName: 'Jules Verne', committerEmail: 'jules@example.com' }],
    ['author', { authorName: 'Cody Smith', authorEmail: 'cody.smith@example.com' }],
    ['committer', { committerName: 'Gemini Ortiz', committerEmail: 'gemini@example.com' }],
    ['author', { authorName: 'Claude Shannon', authorEmail: 'claude.shannon@example.com' }],
  ] as const)(
    'REQ-CON-009 attribution-check passes a human named like an AI product as %s (%j)',
    (_position, identity) => {
      expect(checkCommit(commit('feat: add thing', identity))).toEqual([]);
    },
  );

  it.each([
    'Co-authored-by: Cody Smith <cody@example.com>',
    'Co-authored-by: Devin Jones <devin@example.com>',
    'Co-authored-by: Jules Martin <jules@example.com>',
  ])(
    'REQ-CON-009 attribution-check passes a human co-author named like an AI product: %s',
    (trailer) => {
      expect(checkCommit(commit(`docs: describe the gates\n\n${trailer}`))).toEqual([]);
    },
  );

  it('REQ-CON-009 attribution-check passes prose that mentions a model after "generated with"', () => {
    expect(
      checkCommit(commit('docs: note that ids are generated with gpt4 style counters')),
    ).toEqual([]);
  });

  it.each([
    'Co-authored-by: Claude <noreply@anthropic.com>',
    'Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>',
    'Co-authored-by: devin-ai-integration[bot] <158243242+devin-ai-integration[bot]@users.noreply.github.com>',
    'Co-authored-by: Cursor Agent <cursoragent@cursor.com>',
    'Co-authored-by: Paul Gauthier (aider) <paul@example.com>',
    'Co-authored-by: Gemini Code Assist <noreply@google.com>',
  ])('REQ-CON-009 attribution-check fails an AI or bot co-author: %s', (trailer) => {
    expect(checkCommit(commit(`feat: add thing\n\n${trailer}`))).toHaveLength(1);
  });

  it.each([
    'Generated with Cursor',
    'Written by Devin',
    '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
    'Created using GitHub Copilot.',
    'Generated with Jules',
    'This change was generated with Claude Code.',
  ])('REQ-CON-009 attribution-check fails an AI attribution line: %s', (line) => {
    expect(checkCommit(commit(`feat: add thing\n\n${line}`))).toHaveLength(1);
  });

  it.each([
    ['authorEmail', 'cursoragent@cursor.com'],
    ['authorName', 'devin-ai-integration[bot]'],
    ['committerEmail', '175728472+Copilot@users.noreply.github.com'],
    ['authorName', 'Copilot'],
  ] as const)(
    'REQ-CON-009 attribution-check fails a known AI identity in %s (%s)',
    (field, value) => {
      expect(checkCommit(commit('feat: add thing', { [field]: value }))).toHaveLength(1);
    },
  );

  it('REQ-CON-009 attribution-check allows the GitHub web-flow committer', () => {
    expect(
      checkCommit(
        commit('feat: add thing', {
          committerName: 'GitHub',
          committerEmail: 'noreply@github.com',
        }),
      ),
    ).toEqual([]);
  });

  const dependabot = {
    authorName: 'dependabot[bot]',
    authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
    committerName: 'GitHub',
    committerEmail: 'noreply@github.com',
  };
  const dependabotMessage =
    'chore(deps): bump the aws-sdk group with 11 updates\n\n' +
    'Bumps the aws-sdk group with 11 updates.\n\n' +
    'Signed-off-by: dependabot[bot] <support@github.com>';

  it('CR-044 attribution-check passes a Dependabot commit', () => {
    expect(checkCommit(commit(dependabotMessage, dependabot))).toEqual([]);
  });

  it('CR-044 attribution-check passes Dependabot as committer too', () => {
    expect(
      checkCommit(
        commit(dependabotMessage, {
          ...dependabot,
          committerName: dependabot.authorName,
          committerEmail: dependabot.authorEmail,
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    ['dependabot-bot', '49699333+dependabot[bot]@users.noreply.github.com'],
    ['dependabot[bot]x', '49699333+dependabot[bot]@users.noreply.github.com'],
    ['Dependabot[bot]', '49699333+dependabot[bot]@users.noreply.github.com'],
    ['dependabot[bot]', 'dependabot[bot]@users.noreply.github.com'],
    ['dependabot[bot]', '49699333+dependabot[bot]@users.noreply.github.com.evil.example'],
    ['dependabot[bot]', '12345+ada@users.noreply.github.com'],
    ['renovate[bot]', '29139614+renovate[bot]@users.noreply.github.com'],
  ])('CR-044 attribution-check fails a Dependabot lookalike author (%s <%s>)', (name, email) => {
    const problems = checkCommit(
      commit(dependabotMessage, { ...dependabot, authorName: name, authorEmail: email }),
    );
    expect(problems.length).toBeGreaterThan(0);
  });

  it('CR-044 attribution-check fails a Dependabot commit with an AI co-author trailer', () => {
    const problems = checkCommit(
      commit(`${dependabotMessage}\nCo-authored-by: Claude <noreply@anthropic.com>`, dependabot),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Co-authored-by/);
  });

  it('CR-044 attribution-check fails a Dependabot commit with an AI attribution line', () => {
    expect(
      checkCommit(commit(`chore(deps): bump x\n\nGenerated with Claude Code`, dependabot)),
    ).toHaveLength(1);
  });

  it('CR-044 attribution-check fails a bot committer on a Dependabot-authored commit', () => {
    expect(
      checkCommit(
        commit(dependabotMessage, {
          ...dependabot,
          committerName: 'github-actions[bot]',
          committerEmail: '41898282+github-actions[bot]@users.noreply.github.com',
        }),
      ),
    ).toHaveLength(2);
  });

  it('REQ-CON-009 attribution-check checks PR titles and bodies', () => {
    expect(checkText('feat(engine): add merge batch flush (WP-305)')).toEqual([]);
    expect(checkText(readFixture('commits', 'generated-with.txt'))).toHaveLength(1);
  });

  it('REQ-CON-009 attribution-check parses git log output', () => {
    const raw = ['a1', 'Ada', 'ada@example.com', 'Ada', 'ada@example.com', 'feat: one\n\nbody\n']
      .join('\x00')
      .concat('\x1e\n');
    expect(parseGitLog(raw)).toEqual([
      {
        sha: 'a1',
        authorName: 'Ada',
        authorEmail: 'ada@example.com',
        committerName: 'Ada',
        committerEmail: 'ada@example.com',
        message: 'feat: one\n\nbody\n',
      },
    ]);
  });

  describe('over a commit range', () => {
    let dir = '';
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Ada Lovelace',
          GIT_AUTHOR_EMAIL: 'ada@example.com',
          GIT_COMMITTER_NAME: 'Ada Lovelace',
          GIT_COMMITTER_EMAIL: 'ada@example.com',
        },
      });

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'spur-attribution-'));
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'chore: initial commit');
      git('commit', '-q', '--allow-empty', '-m', 'feat(engine): add merge batch flush');
      git('commit', '-q', '--allow-empty', '-m', readFixture('commits', 'ai-co-author.txt'));
    });

    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('REQ-CON-009 attribution-check fails a range containing an AI co-authored commit', () => {
      const findings = checkCommitRange('HEAD~2..HEAD', dir);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.problems[0]).toMatch(/Co-authored-by/);
    });

    it('REQ-CON-009 attribution-check passes a clean range', () => {
      expect(checkCommitRange('HEAD~2..HEAD~1', dir)).toEqual([]);
    });
  });
});
