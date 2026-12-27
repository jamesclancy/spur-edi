import { randomBytes } from 'node:crypto';
import type { BundleEntities, BundleMappingVersion } from '@spur/db';
import { isSpurError } from '@spur/domain';
import * as runtime from '@spur/script-runtime';
import { compileMapping, MAX_SOURCE_BYTES, SDK_VERSION, sourceHash } from '@spur/script-runtime';
import { describe, expect, it, vi } from 'vitest';
import {
  BUNDLE_MAX_COMPILES,
  BUNDLE_MAX_SOURCE_BYTES,
  mappingAuditImage,
  recompileBundleMappings,
  sameAuthoredVersion,
  withStoredVersions,
} from '../src/sources/bundle-recompile.ts';
import { databaseMappingsSource, MAPPING_ENTRY_PATH } from '../src/sources/mappings.ts';

// WP-538 unit tests of the bundle import's recompile step over inline bundles and the real
// compiler (REQ-SCR-001, REQ-SEC-007, Q-655, Q-656, Q-657). The integration tests in
// bundle-recompile.int.test.ts run the same step through previewConfigImport and
// applyConfigImport on Postgres.

vi.mock('@spur/script-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@spur/script-runtime')>();
  return { ...actual, compileMapping: vi.fn(actual.compileMapping) };
});

const SOURCE = `import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping((input) => ({ copied: input }));
`;
const DRAFT_SOURCE = `${SOURCE}// the draft\n`;

const empty = (): BundleEntities => ({
  partners: [],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [],
  routes: [],
  rules: [],
  grammars: [],
  mappings: [],
  codeLists: [],
});

const version = (n: number, source: string, extra: Partial<BundleMappingVersion> = {}) => ({
  version: n,
  source,
  compiledJs: 'globalThis.TAMPERED = true;',
  sourceMap: '{"version":3,"mappings":"TAMPERED"}',
  sdkVersion: '9.9.9',
  sourceHash: sourceHash(source),
  notes: null,
  ...extra,
});

const mapping = (code: string, versions: BundleMappingVersion[], draft?: BundleMappingVersion) => ({
  code,
  name: 'M',
  fromEditype: 'json',
  fromMessageType: 'in',
  toEditype: 'json',
  toMessageType: 'out',
  currentVersion: versions.at(-1)?.version ?? null,
  versions,
  ...(draft === undefined ? {} : { draft }),
});

const bundleOf = (...mappings: ReturnType<typeof mapping>[]): BundleEntities => ({
  ...empty(),
  mappings,
});

async function fresh(source: string) {
  const compiled = await compileMapping({ entry: { path: MAPPING_ENTRY_PATH, source } });
  if (!compiled.ok) throw new Error('the test source does not compile');
  return {
    compiledJs: compiled.compiledJs,
    sourceMap: compiled.sourceMap,
    sdkVersion: compiled.sdkVersion,
    sourceHash: compiled.sourceHash,
  };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (isSpurError(error)) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error('expected a refusal');
}

type Recompiled = ReturnType<typeof mapping> & {
  versions: BundleMappingVersion[];
  draft?: BundleMappingVersion;
};
const mappingsOf = (entities: BundleEntities) => entities.mappings as unknown as Recompiled[];

describe('WP-538 bundle recompile', () => {
  it('Q-655 REQ-SCR-001 every version and draft carries the fresh compile, never the bundle script', async () => {
    const out = await recompileBundleMappings(
      bundleOf(mapping('M1', [version(1, SOURCE)], version(2, DRAFT_SOURCE))),
    );
    const [m] = mappingsOf(out);
    expect(m?.versions[0]).toEqual({
      version: 1,
      source: SOURCE,
      notes: null,
      ...(await fresh(SOURCE)),
    });
    expect(m?.draft).toEqual({
      version: 2,
      source: DRAFT_SOURCE,
      notes: null,
      ...(await fresh(DRAFT_SOURCE)),
    });
    expect(JSON.stringify(out)).not.toContain('TAMPERED');
  });

  it('Q-655 AC4 null scripts, null source maps and another SDK version import and store the fresh compile', async () => {
    const odd = version(1, SOURCE, { compiledJs: null, sourceMap: null, sdkVersion: '0.0.0-old' });
    const oddDraft = version(2, DRAFT_SOURCE, { compiledJs: null, sourceMap: null });
    const [m] = mappingsOf(await recompileBundleMappings(bundleOf(mapping('M1', [odd], oddDraft))));
    expect(m?.versions[0]).toMatchObject({ ...(await fresh(SOURCE)), sdkVersion: SDK_VERSION });
    expect(m?.draft).toMatchObject(await fresh(DRAFT_SOURCE));
  });

  it('Q-655 AC6 bundles that differ only in compiled fields recompile to the same entities', async () => {
    const a = bundleOf(mapping('M1', [version(1, SOURCE)]));
    const b = bundleOf(mapping('M1', [version(1, SOURCE, await fresh(SOURCE))]));
    expect(await recompileBundleMappings(a)).toEqual(await recompileBundleMappings(b));
  });

  it('Q-656 AC3 REQ-SCR-001 a published version with a syntax error is CONFIG_INVALID with line and column', async () => {
    const marker = `SECRET_${randomBytes(4).toString('hex')}`;
    const broken = `export default {\n  ${marker}: (\n`;
    const r = await refusal(
      recompileBundleMappings(bundleOf(mapping('M1', [version(1, SOURCE), version(2, broken)]))),
    );
    expect(r.code).toBe('CONFIG_INVALID');
    expect(r.message).toMatch(/^mappings M1 version 2 does not compile at line \d+ column \d+$/);
    expect(r.message).not.toContain(marker);
  });

  it('Q-656 AC3 REQ-SCR-001 a disallowed import such as node:fs is CONFIG_INVALID naming the version', async () => {
    const r = await refusal(
      recompileBundleMappings(
        bundleOf(mapping('M1', [version(1, `import fs from 'node:fs';\nexport default fs;\n`)])),
      ),
    );
    expect(r).toEqual({
      code: 'CONFIG_INVALID',
      message: 'mappings M1 version 1 does not compile at line 1 column 16',
    });
  });

  it('Q-656 AC3 a draft that does not compile refuses the bundle, naming the draft version', async () => {
    const r = await refusal(
      recompileBundleMappings(
        bundleOf(mapping('M1', [version(1, SOURCE)], version(2, 'export {'))),
      ),
    );
    expect(r.code).toBe('CONFIG_INVALID');
    expect(r.message).toMatch(
      /^mappings M1 draft version 2 does not compile at line 1 column \d+$/,
    );
  });

  it('Q-656 the step stops at the first refusal and compiles one at a time', async () => {
    let running = 0;
    let most = 0;
    const seen: string[] = [];
    const compile = async (source: string) => {
      running += 1;
      most = Math.max(most, running);
      seen.push(source);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      return source === 'bad'
        ? { ok: false as const, diagnostics: [] }
        : runtime.compileMapping({ entry: { path: MAPPING_ENTRY_PATH, source } });
    };
    const r = await refusal(
      recompileBundleMappings(
        bundleOf(
          mapping('M1', [version(1, SOURCE), version(2, 'bad')]),
          mapping('M2', [version(1, SOURCE)]),
        ),
        compile,
      ),
    );
    expect(r).toEqual({
      code: 'CONFIG_INVALID',
      message: 'mappings M1 version 2 does not compile',
    });
    expect(seen).toEqual([SOURCE, 'bad']);
    expect(most).toBe(1);
  });

  it('Q-657 AC9 REQ-SEC-007 more than 1,000 compiles is refused before the first compile', async () => {
    expect(BUNDLE_MAX_COMPILES).toBe(1_000);
    const compile = vi.fn();
    const versions = Array.from({ length: BUNDLE_MAX_COMPILES }, (_, i) => version(i + 1, SOURCE));
    const over = bundleOf(mapping('M1', versions, version(BUNDLE_MAX_COMPILES + 1, SOURCE)));
    expect(await refusal(recompileBundleMappings(over, compile))).toEqual({
      code: 'CONFIG_INVALID',
      message: 'The bundle holds 1001 mapping versions and drafts; the limit is 1000',
    });
    expect(compile).not.toHaveBeenCalled();
  });

  it('Q-657 AC9 REQ-SEC-007 more than 64 MiB of mapping source is refused before the first compile', async () => {
    const compile = vi.fn();
    const big = 'x'.repeat(MAX_SOURCE_BYTES);
    const count = Math.floor(BUNDLE_MAX_SOURCE_BYTES / MAX_SOURCE_BYTES) + 1;
    const versions = Array.from({ length: count }, (_, i) => version(i + 1, big));
    const r = await refusal(recompileBundleMappings(bundleOf(mapping('M1', versions)), compile));
    expect(r.code).toBe('CONFIG_INVALID');
    expect(r.message).toBe(
      `The bundle holds ${count * MAX_SOURCE_BYTES} bytes of mapping source; the limit is ${BUNDLE_MAX_SOURCE_BYTES} bytes`,
    );
    expect(compile).not.toHaveBeenCalled();
  });

  it('REQ-SEC-007 AC9 a source over 1 MB is refused with the compiler diagnostic position', async () => {
    const over = `// ${'x'.repeat(MAX_SOURCE_BYTES)}\nexport default 1;\n`;
    expect(
      await refusal(recompileBundleMappings(bundleOf(mapping('M1', [version(1, over)])))),
    ).toEqual({
      code: 'CONFIG_INVALID',
      message: 'mappings M1 version 1 does not compile at line 1 column 1',
    });
  });

  it('Q-217 AC5 a bundle without mappings is not compiled at all', async () => {
    const compile = vi.fn();
    const entities = empty();
    expect(await recompileBundleMappings(entities, compile)).toBe(entities);
    expect(compile).not.toHaveBeenCalled();
  });

  it('REQ-SCR-001 AC10 the import and saveMappingDraft compile with the same entry path and no lib modules', async () => {
    const spy = vi.mocked(runtime.compileMapping);
    spy.mockClear();
    await recompileBundleMappings(bundleOf(mapping('M1', [version(1, SOURCE)])));
    // A source over the limit returns before saveDraft touches the database.
    const over = `// ${'x'.repeat(MAX_SOURCE_BYTES)}\n`;
    const source = databaseMappingsSource({} as never, { tenantId: 't', userId: 'u' });
    const saved = await source.saveDraft(
      {
        code: 'M1',
        name: 'M',
        fromEditype: 'json',
        fromMessageType: 'in',
        toEditype: 'json',
        toMessageType: 'out',
        source: over,
      },
      async () => {},
    );
    expect(saved).toMatchObject({ errors: [expect.any(Object)] });
    expect(spy.mock.calls).toEqual([
      [{ entry: { path: MAPPING_ENTRY_PATH, source: SOURCE } }],
      [{ entry: { path: MAPPING_ENTRY_PATH, source: over } }],
    ]);
  });

  it('SPEC-Q-660 Q-217 point 2 a version the target holds with the same source is compared as stored', () => {
    const stored = version(1, SOURCE, { compiledJs: 'old compiler', sdkVersion: '0.0.0-old' });
    const target = bundleOf(mapping('M1', [stored]), mapping('M3', [version(1, SOURCE)]));
    const incoming = bundleOf(
      mapping('M1', [version(1, SOURCE, { compiledJs: 'new' }), version(2, SOURCE)]),
      mapping('M2', [version(1, SOURCE)]),
      mapping('M3', [version(1, `${SOURCE}// other\n`)]),
    );
    const out = mappingsOf(withStoredVersions(incoming, target));
    expect(out[0]?.versions).toEqual([stored, version(2, SOURCE)]);
    expect(out[1]).toBe(incoming.mappings[1]);
    expect(out[2]).toBe(incoming.mappings[2]);
    // Equal versions, or none kept, give the bundle back as it is.
    const same = bundleOf(mapping('M1', [stored]));
    expect(withStoredVersions(same, target)).toBe(same);
  });

  it('REQ-CON-008 REQ-API-008 AC8 WP-719 AC4 the audit image of a mapping holds no source or script, only its digest and length', () => {
    const image = mapping('M1', [version(1, SOURCE), version(2, SOURCE, { compiledJs: null })]);
    const audited = mappingAuditImage(image);
    const digest = { sourceSha256: sourceHash(SOURCE), sourceBytes: Buffer.byteLength(SOURCE) };
    expect(audited?.versions).toEqual([
      {
        version: 1,
        sdkVersion: '9.9.9',
        sourceHash: sourceHash(SOURCE),
        notes: null,
        ...digest,
        compiled: true,
      },
      {
        version: 2,
        sdkVersion: '9.9.9',
        sourceHash: sourceHash(SOURCE),
        notes: null,
        ...digest,
        compiled: false,
      },
    ]);
    expect(JSON.stringify(audited)).not.toContain('defineMapping');
    expect(mappingAuditImage(null)).toBeNull();
    expect(mappingAuditImage({ code: 'P' })).toEqual({ code: 'P' });
  });

  it('Q-657 AC9 exactly 1,000 compiles is within the limit', async () => {
    const compile = vi.fn(async (source: string) =>
      runtime.compileMapping({ entry: { path: MAPPING_ENTRY_PATH, source } }),
    );
    const versions = Array.from({ length: BUNDLE_MAX_COMPILES - 1 }, (_, i) =>
      version(i + 1, 'export default 1;'),
    );
    const at = bundleOf(mapping('M1', versions, version(BUNDLE_MAX_COMPILES, 'export default 1;')));
    await recompileBundleMappings(at, compile);
    expect(compile).toHaveBeenCalledTimes(BUNDLE_MAX_COMPILES);
  });

  it('Q-660 a version whose notes differ from the target one is not the same version', () => {
    const stored = version(1, SOURCE, { compiledJs: 'old compiler', notes: 'first' });
    const target = bundleOf(mapping('M1', [stored]));
    const incoming = bundleOf(mapping('M1', [version(1, SOURCE, { notes: 'other' })]));
    expect(withStoredVersions(incoming, target)).toBe(incoming);
    expect(sameAuthoredVersion(stored, version(1, SOURCE, { notes: 'first' }))).toBe(true);
    expect(sameAuthoredVersion(stored, version(1, SOURCE, { notes: 'other' }))).toBe(false);
  });
});
