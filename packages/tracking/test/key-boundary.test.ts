import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { keys, parseItemKey } from '../src/keys.ts';
import { findKeyLiterals } from './key-literals.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCE_DIRS = ['src', 'contract', 'schema'];
// cdk.out holds synthesized templates and, from WP-602, bundled function code that includes
// packages/tracking itself (WP-601).
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.turbo', 'test', 'fixtures', 'cdk.out']);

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

describe('REQ-TRK-001 CR-029 whole sort keys', () => {
  it('REQ-TRK-001 CR-029 any non-empty filename, control number or state key parses back (property)', () => {
    const value = fc
      .array(fc.oneof(fc.constant('#'), fc.string({ minLength: 1, maxLength: 5 })), {
        minLength: 1,
        maxLength: 8,
      })
      .map((parts) => parts.join(''));
    const t = '0190a000-0000-7000-8000-000000000001';
    const cn = { partnerId: 'p1', standard: 'x12', level: 'group', direction: 'in' };
    fc.assert(
      fc.property(value, (v) => {
        const seen = keys.inboundSeen(t, 'ch', 'ab', v);
        const number = keys.controlNumber(t, { ...cn, value: v });
        const state = keys.stateEntry(t, 'ns', v);
        expect(parseItemKey(seen)).toMatchObject({ type: 'inboundSeen', filename: v });
        expect(parseItemKey(number)).toMatchObject({ type: 'controlNumber', value: v });
        expect(parseItemKey(state)).toMatchObject({ type: 'stateEntry', key: v });
        expect([seen.PK, number.PK, state.PK]).toEqual([
          keys.inboundSeen(t, 'ch', 'ab', 'x').PK,
          keys.controlNumber(t, { ...cn, value: 'x' }).PK,
          keys.stateEntry(t, 'ns', 'x').PK,
        ]);
      }),
    );
  });
});
