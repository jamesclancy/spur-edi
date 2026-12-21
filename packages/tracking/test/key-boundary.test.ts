import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findKeyLiterals } from './key-literals.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCE_DIRS = ['src', 'contract', 'schema'];
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.turbo', 'test', 'fixtures']);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(c|m)?[jt]sx?$/.test(name)) out.push(path);
  }
  return out;
}

/** Source of every workspace package except packages/tracking, plus infra if present. */
function otherSources(): string[] {
  const files: string[] = [];
  for (const group of ['apps', 'packages', 'tools']) {
    let names: string[] = [];
    try {
      names = readdirSync(join(root, group));
    } catch {
      continue;
    }
    for (const name of names) {
      if (group === 'packages' && name === 'tracking') continue;
      for (const dir of SOURCE_DIRS) {
        const path = join(root, group, name, dir);
        try {
          if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
        } catch {
          // no such source folder
        }
      }
    }
  }
  try {
    files.push(...sourceFiles(join(root, 'infra')));
  } catch {
    // infra/ arrives with WP-601
  }
  return files;
}

describe('REQ-TRK-001 only packages/tracking builds tracking keys', () => {
  it('REQ-TRK-001 the check finds key literals in code and ignores comments', () => {
    const template = ['const pk = `T#', '$', '{tenantId}#A#', '$', '{id}`;'].join('');
    expect(findKeyLiterals(template)).toEqual(['T#']);
    expect(findKeyLiterals("const pk = 'ACKDUE#' + bucket;")).toEqual(['ACKDUE#']);
    expect(findKeyLiterals('const pk = "PROC#" + shard;')).toEqual(['PROC#']);
    expect(
      findKeyLiterals('// `T#<t>#A#<id>` / `META`\n/** `PROC#<0..15>` */\nconst x = 1;'),
    ).toEqual([]);
    expect(findKeyLiterals("const url = 'http://example.com/T'; const ok = 'UNT';")).toEqual([]);
  });

  it('REQ-TRK-001 no other package source contains T#, ACKDUE# or PROC# literals', () => {
    const files = otherSources();
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.flatMap((file) =>
      findKeyLiterals(readFileSync(file, 'utf8')).map((p) => `${relative(root, file)}: ${p}`),
    );
    expect(offenders).toEqual([]);
  });
});
