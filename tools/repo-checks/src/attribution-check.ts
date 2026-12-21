import { git } from './git.ts';

/**
 * Section 17 gate 7 and REQ-CON-009: commits are authored and committed by the
 * human running the factory, with no AI co-author trailers or AI attribution.
 */

export interface CommitInfo {
  sha: string;
  authorName: string;
  authorEmail: string;
  committerName: string;
  committerEmail: string;
  message: string;
}

export interface CommitFinding {
  sha: string;
  problems: string[];
}

/** Names of AI coding assistants and their vendors, as they appear in names, emails and trailers. */
const AI_TOOL =
  /\b(?:claude|anthropic|copilot|chatgpt|openai|gpt-?\d\w*|gemini|codex|cursor(?:agent)?|codeium|windsurf|devin|aider|tabnine|codewhisperer|amazon q|cody|jules)\b/i;

/** Bot accounts: GitHub App identities and the usual automation names. */
const BOT = /\[bot\]|\bbot\b|[-_.]bot@|\b(?:dependabot|renovate|github-actions)\b/i;

const CO_AUTHOR = /^\s*co-authored-by:\s*(.*)$/gim;
const GENERATED_LINE = /^.*\b(?:generated|written|created|authored)\s+(?:with|by|using)\b.*$/gim;

const isMachineIdentity = (value: string): boolean => AI_TOOL.test(value) || BOT.test(value);

/** Problems in free text: a commit message, PR title or PR body. */
export function checkText(text: string): string[] {
  const problems: string[] = [];
  for (const match of text.matchAll(CO_AUTHOR)) {
    const who = (match[1] ?? '').trim();
    if (isMachineIdentity(who))
      problems.push(`Co-authored-by trailer names an AI tool or bot: ${who}`);
  }
  for (const match of text.matchAll(GENERATED_LINE)) {
    const line = match[0].trim();
    if (AI_TOOL.test(line)) problems.push(`AI attribution line: ${line}`);
  }
  return problems;
}

export function checkCommit(commit: CommitInfo): string[] {
  const problems: string[] = [];
  const identities = [
    ['author name', commit.authorName],
    ['author email', commit.authorEmail],
    ['committer name', commit.committerName],
    ['committer email', commit.committerEmail],
  ] as const;
  for (const [label, value] of identities) {
    if (isMachineIdentity(value)) problems.push(`${label} is a bot or AI identity: ${value}`);
  }
  return [...problems, ...checkText(commit.message)];
}

const FIELD = '\x00';
const RECORD = '\x1e';
export const GIT_LOG_FORMAT = ['%H', '%an', '%ae', '%cn', '%ce', '%B'].join('%x00').concat('%x1e');

export function parseGitLog(raw: string): CommitInfo[] {
  return raw
    .split(RECORD)
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record.trim() !== '')
    .map((record) => {
      const [
        sha = '',
        authorName = '',
        authorEmail = '',
        committerName = '',
        committerEmail = '',
        message = '',
      ] = record.split(FIELD);
      return { sha, authorName, authorEmail, committerName, committerEmail, message };
    });
}

/** Checks every commit in a git revision range such as `origin/main..HEAD`. */
export function checkCommitRange(range: string, cwd: string): CommitFinding[] {
  const raw = git(['log', `--format=${GIT_LOG_FORMAT}`, range, '--'], cwd);
  return parseGitLog(raw)
    .map((commit) => ({ sha: commit.sha, problems: checkCommit(commit) }))
    .filter((finding) => finding.problems.length > 0);
}
