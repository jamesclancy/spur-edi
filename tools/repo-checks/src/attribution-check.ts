import { git } from './git.ts';

/**
 * Section 17 gate 7 and REQ-CON-009: commits are authored and committed by the
 * human running the factory, with no AI co-author trailers or AI attribution.
 * The one exception is Dependabot's update commits (CR-045).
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

/*
 * Identities (author, committer, co-author) are matched only by machine signals: exact
 * known AI identities, AI vendor service addresses and bot accounts. Product words that
 * are also human first names (Devin, Cody, Jules, Gemini, Cursor, Aider, Claude ...) never
 * flag a person on their own; they count only in attribution-line context or with a
 * vendor qualifier.
 */

/** Whole identity names (case-insensitive, trimmed) that only an AI tool uses. */
const AI_NAMES = new Set([
  'claude',
  'claude code',
  'anthropic',
  'copilot',
  'github copilot',
  'chatgpt',
  'openai',
  'openai codex',
  'codex',
  'cursor agent',
  'cursoragent',
  'devin ai',
  'devin-ai-integration',
  'gemini code assist',
  'google jules',
  'amazon q',
  'amazon q developer',
  'codewhisperer',
  'sourcegraph cody',
  'tabnine',
  'codeium',
  'windsurf',
]);

/** Email local parts (after a GitHub `12345+` prefix) that only an AI tool uses. */
const AI_LOCAL_PARTS = new Set([
  'claude',
  'claude-code',
  'copilot',
  'chatgpt',
  'codex',
  'openai',
  'anthropic',
  'cursoragent',
  'devin-ai-integration',
]);

/** Domains of AI vendors; a service local part there marks a tool, not an employee. */
const AI_VENDOR_DOMAIN =
  /(?:^|\.)(?:anthropic\.com|claude\.ai|openai\.com|cursor\.(?:com|sh)|cognition(?:-labs)?\.(?:ai|com)|aider\.chat|codeium\.com|windsurf\.com|tabnine\.com)$/i;
const SERVICE_LOCAL_PART = /^(?:no-?reply|bot|agent|ai|assistant|[a-z0-9-]*(?:agent|bot|assist))$/i;

/** Names that mark an AI tool by a suffix, such as `Jane Doe (aider)`. */
const AI_NAME_SUFFIX = /\((?:aider|ai|claude|copilot|cursor|codex)\)\s*$/i;

/** Bot accounts: GitHub App identities and the usual automation names. */
const BOT_NAME = /\[bot\]|\bbot\b|^(?:dependabot|renovate|github-actions)$/i;
const BOT_LOCAL_PART = /\[bot\]|(?:^|[-_.])bot$|^(?:dependabot|renovate|github-actions)$/i;

/** Product words, ambiguous with human names, used only in attribution lines. */
const AI_TOOL_WORD =
  /^(?:claude|anthropic|copilot|chatgpt|openai|gpt-?\d\w*|gemini|codex|cursor|codeium|windsurf|devin|aider|tabnine|codewhisperer|amazon q|cody|jules)\b/i;
/** Product names that are unambiguous wherever an attribution phrase precedes them. */
const AI_PRODUCT =
  /^(?:claude(?:\s+code)?|anthropic|(?:github\s+)?copilot|chatgpt|openai|codewhisperer|tabnine|codeium|windsurf)\b/i;

const CO_AUTHOR = /^\s*co-authored-by:\s*(.*)$/gim;
const ATTRIBUTION = /\b(?:generated|written|created|authored)\s+(?:with|by|using)\s+/gi;
/** What may sit between the attribution phrase and the tool: brackets, articles, vendors. */
const TOOL_PREFIX =
  /^[[(*_`"']*(?:the\s+|an?\s+)?(?:github\s+|google\s+|sourcegraph\s+|openai\s+)?/i;

function isMachineName(name: string): boolean {
  const value = name.trim();
  return AI_NAMES.has(value.toLowerCase()) || AI_NAME_SUFFIX.test(value) || BOT_NAME.test(value);
}

function isMachineEmail(email: string): boolean {
  const value = email.trim().toLowerCase();
  const at = value.lastIndexOf('@');
  if (at < 0) return false;
  const local = value.slice(0, at).replace(/^\d+\+/, '');
  const domain = value.slice(at + 1);
  if (AI_LOCAL_PARTS.has(local) || BOT_LOCAL_PART.test(local)) return true;
  return AI_VENDOR_DOMAIN.test(domain) && SERVICE_LOCAL_PART.test(local);
}

/** A `Name <email>` trailer value, or a bare name or email. */
function isMachineIdentity(value: string): boolean {
  const match = /^(.*?)\s*<([^>]*)>\s*$/.exec(value);
  if (match) return isMachineName(match[1] ?? '') || isMachineEmail(match[2] ?? '');
  return value.includes('@') ? isMachineEmail(value) : isMachineName(value);
}

/** True when an attribution phrase in the line is followed by an AI tool. */
function isAttributionLine(line: string): boolean {
  // The usual trailer form starts the line, after any emoji or punctuation.
  const leading = /^[^\p{L}\p{N}]*$/u;
  for (const match of line.matchAll(ATTRIBUTION)) {
    const before = line.slice(0, match.index);
    const rest = line.slice(match.index + match[0].length).replace(TOOL_PREFIX, '');
    if (leading.test(before) ? AI_TOOL_WORD.test(rest) : AI_PRODUCT.test(rest)) return true;
  }
  return false;
}

/** Problems in free text: a commit message, PR title or PR body. */
export function checkText(text: string): string[] {
  const problems: string[] = [];
  for (const match of text.matchAll(CO_AUTHOR)) {
    const who = (match[1] ?? '').trim();
    if (isMachineIdentity(who))
      problems.push(`Co-authored-by trailer names an AI tool or bot: ${who}`);
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (isAttributionLine(line)) problems.push(`AI attribution line: ${line}`);
  }
  return problems;
}

/*
 * CR-045: Dependabot is the one bot allowed to author a commit. Only its exact GitHub App
 * identity, name and email together, is exempt; any other spelling stays a bot identity.
 * The message checks (AI co-author trailers, attribution lines) still apply to its commits.
 * Git identities are not authenticated, so in a PR the exemption also needs the PR to have
 * been opened by the `dependabot[bot]` login (`prAuthor`, from the GitHub event in CI).
 */
const DEPENDABOT_NAME = 'dependabot[bot]';
const DEPENDABOT_EMAIL = '49699333+dependabot[bot]@users.noreply.github.com';
export const DEPENDABOT_LOGIN = 'dependabot[bot]';

export interface CheckOptions {
  /**
   * Login of the PR author. Undefined outside a PR (no PR context): the identity alone
   * decides. When set, the Dependabot exemption applies only if it is `dependabot[bot]`.
   */
  prAuthor?: string | undefined;
}

function isDependabot(name: string, email: string, options: CheckOptions): boolean {
  if (options.prAuthor !== undefined && options.prAuthor !== DEPENDABOT_LOGIN) return false;
  return name === DEPENDABOT_NAME && email === DEPENDABOT_EMAIL;
}

export function checkCommit(commit: CommitInfo, options: CheckOptions = {}): string[] {
  const problems: string[] = [];
  const authorExempt = isDependabot(commit.authorName, commit.authorEmail, options);
  const committerExempt = isDependabot(commit.committerName, commit.committerEmail, options);
  const identities = [
    ['author name', commit.authorName, authorExempt],
    ['author email', commit.authorEmail, authorExempt],
    ['committer name', commit.committerName, committerExempt],
    ['committer email', commit.committerEmail, committerExempt],
  ] as const;
  for (const [label, value, exempt] of identities) {
    if (exempt) continue;
    const machine = label.endsWith('email') ? isMachineEmail(value) : isMachineName(value);
    if (machine) problems.push(`${label} is a bot or AI identity: ${value}`);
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
export function checkCommitRange(
  range: string,
  cwd: string,
  options: CheckOptions = {},
): CommitFinding[] {
  const raw = git(['log', `--format=${GIT_LOG_FORMAT}`, range, '--'], cwd);
  return parseGitLog(raw)
    .map((commit) => ({ sha: commit.sha, problems: checkCommit(commit, options) }))
    .filter((finding) => finding.problems.length > 0);
}
