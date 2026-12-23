import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from './helpers.ts';

const script = join(repoRoot, '.claude/skills/spur-factory/scripts/status.mjs');

interface Repo {
  /** Commit subjects on origin/main. */
  readonly subjects?: readonly string[];
  /** Titles of merged PRs. */
  readonly merged?: readonly string[];
  readonly open?: readonly { readonly title: string; readonly branch: string }[];
}

interface WorkPackage {
  readonly id: string;
  readonly title: string;
  readonly deps: readonly string[];
  readonly status: string;
  readonly branch: string | null;
  readonly waitingOn?: readonly string[];
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'spur-factory-status-'));
  mkdirSync(join(root, 'specs/wp'), { recursive: true });
  mkdirSync(join(root, 'bin'));
  writeWp('WP-301-job-framework', 'none');
  writeWp('WP-301b-worker-lambda-entries', 'WP-301');
  writeWp('WP-310-local-runner', 'WP-301b');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeWp(name: string, deps: string): void {
  const text = `# ${name}\nPhase: P3 · Packages: packages/engine · Depends on: ${deps}\n`;
  writeFileSync(join(root, 'specs/wp', `${name}.md`), text);
}

function writeCommand(name: string, body: string): void {
  const path = join(root, 'bin', name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** Runs the script against stub `git` and `gh` commands and returns its work packages by id. */
function status(repo: Repo): Record<string, WorkPackage> {
  const pr = (title: string, branch: string, number: number) => ({
    number,
    title,
    headRefName: branch,
    labels: [],
    isDraft: false,
    url: '',
  });
  const merged = (repo.merged ?? []).map((title, i) => pr(title, 'merged', i + 1));
  const open = (repo.open ?? []).map((p, i) => pr(p.title, p.branch, i + 100));
  writeFileSync(join(root, 'log.txt'), (repo.subjects ?? []).join('\n'));
  writeFileSync(join(root, 'merged.json'), JSON.stringify(merged));
  writeFileSync(join(root, 'open.json'), JSON.stringify(open));
  writeCommand('git', 'case "$1" in rev-parse) echo abc ;; log) cat log.txt ;; esac');
  writeCommand(
    'gh',
    'case "$*" in *"--state merged"*) cat merged.json ;; *) cat open.json ;; esac',
  );
  const out = execFileSync(process.execPath, [script, '--json', '--no-fetch'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH ?? ''}` },
  });
  const { workPackages } = JSON.parse(out) as { workPackages: WorkPackage[] };
  return Object.fromEntries(workPackages.map((wp) => [wp.id, wp]));
}

describe('factory status with suffixed work package ids', () => {
  it('lists WP-301 and WP-301b separately, each with its own title and dependencies', () => {
    const wps = status({});
    expect(Object.keys(wps)).toEqual(['WP-301', 'WP-301b', 'WP-310']);
    expect(wps['WP-301']).toMatchObject({
      title: 'WP-301-job-framework',
      deps: [],
      status: 'ready',
    });
    expect(wps['WP-301b']).toMatchObject({
      title: 'WP-301b-worker-lambda-entries',
      waitingOn: ['WP-301'],
    });
    expect(wps['WP-310']).toMatchObject({ waitingOn: ['WP-301b'] });
  });

  it.each([
    ['commit subject', (title: string): Repo => ({ subjects: [title] })],
    ['merged PR title', (title: string): Repo => ({ merged: [title] })],
  ])('a %s marks only the exact id done', (_source, repo) => {
    const base = status(repo('feat(engine): add job framework (WP-301)'));
    expect(base['WP-301']?.status).toBe('done');
    expect(base['WP-301b']?.status).toBe('ready');

    const suffixed = status(repo('feat(worker): add lambda entries (WP-301b)'));
    expect(suffixed['WP-301']?.status).toBe('ready');
    expect(suffixed['WP-301b']?.status).toBe('done');
  });

  it.each([
    [
      'title',
      { title: 'feat(engine): add job framework (WP-301)', branch: 'one' },
      { title: 'feat(worker): add lambda entries (WP-301b)', branch: 'two' },
    ],
    [
      'branch name',
      { title: 'wip', branch: 'wp-301-job-framework' },
      { title: 'wip', branch: 'wp-301b-worker-lambda-entries' },
    ],
  ])('matches open PRs to the exact id by %s', (_source, base, suffixed) => {
    const wps = status({ open: [base, suffixed] });
    expect(wps['WP-301']).toMatchObject({ status: 'needs-review', branch: base.branch });
    expect(wps['WP-301b']).toMatchObject({ status: 'needs-review', branch: suffixed.branch });
  });
});
