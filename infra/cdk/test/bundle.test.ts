import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { bundleEntry, copyEntryFiles, isRuntimeFile, REPO_ROOT } from '../src/functions/bundle.ts';
import { API_FUNCTION_ENTRIES, apiEntryFor } from '../src/stacks/api-stack.ts';
import { RECEIVE_EVENT_ENTRY } from '../src/stacks/inbound-stack.ts';
import { MCP_FUNCTION_ENTRY } from '../src/stacks/mcp-stack.ts';
import { MIGRATE_FUNCTION_ENTRY } from '../src/stacks/migrate-stack.ts';
import { FUNCTION_ENTRIES } from '../src/stacks/workers-stack.ts';
import { AWS_ENV } from './bundle-env.ts';

/** The probe the child runs: load the handler, then resolve the sandbox files as wasm.ts does. */
const PROBE = `
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
const url = new URL('./dist/index.js', 'file://' + process.cwd() + '/');
const mod = await import(url.href);
const fromQuickJs = createRequire(createRequire(url).resolve('quickjs-emscripten'));
const wasm = fromQuickJs.resolve('@jitl/quickjs-wasmfile-release-asyncify/wasm');
console.log(JSON.stringify({ handler: typeof mod.handler, wasm, wasmExists: existsSync(wasm) }));
`;

/** Loads a bundle's handler only. */
const PROBE_HANDLER = `
const mod = await import(new URL('./dist/index.js', 'file://' + process.cwd() + '/').href);
console.log(JSON.stringify({ handler: typeof mod.handler }));
`;

describe('REQ-ARC-005 AC11 function bundle', () => {
  it.each([
    ['job-process', FUNCTION_ENTRIES.process],
    ['job-ingest (WP-602c)', RECEIVE_EVENT_ENTRY],
  ])(
    'REQ-ARC-005 AC11 bundles %s with esbuild and the bundle loads its handler without AWS access',
    (_, entry) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'b602-bundle-')));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      bundleEntry(entry, dir);
      expect(existsSync(join(dir, 'dist', 'index.js'))).toBe(true);
      // The QuickJS worker thread entry sits next to the bundle (WP-202, ADR-004).
      expect(existsSync(join(dir, 'dist', 'worker.js'))).toBe(true);
      // Outside the repository, with no AWS variable or credential: a bare import that the bundle
      // left out would fail here, as would any call to AWS at load.
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? '', AWS_EC2_METADATA_DISABLED: 'true', ...AWS_ENV },
        encoding: 'utf8',
        timeout: 60_000,
      });
      const result = JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as {
        handler: string;
        wasm: string;
        wasmExists: boolean;
      };
      expect(result.handler).toBe('function');
      expect(result.wasmExists).toBe(true);
      expect(result.wasm.startsWith(dir)).toBe(true);
      // Only run-time files of the copied packages: no declarations, source maps or READMEs.
      const copied = readdirSync(join(dir, 'node_modules'), { recursive: true }).map(String);
      expect(copied.length).toBeGreaterThan(0);
      expect(copied.filter((file) => !isRuntimeFile(file))).toEqual([]);
    },
    120_000,
  );

  it('REQ-ARC-005 the copy filter drops declarations, source maps and READMEs and keeps code and licences', () => {
    for (const file of ['dist/index.d.ts', 'dist/index.d.mts', 'dist/index.js.map', 'README.md']) {
      expect(isRuntimeFile(file)).toBe(false);
    }
    for (const file of [
      'dist/index.js',
      'dist/emscripten-module.wasm',
      'LICENSE',
      'package.json',
    ]) {
      expect(isRuntimeFile(file)).toBe(true);
    }
  });

  it('REQ-ARC-005 REQ-API-006 WP-607 AC5 WP-608c AC9 bundles api with the web, CLI and (staging) holdout runner manifests and loads the api, inbound-http and import (WP-720) handlers without AWS access', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'b602b-bundle-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    // Staging's entry: prod's files plus the runner's manifest (Q-867).
    bundleEntry(apiEntryFor('staging'), join(dir, 'api'));
    expect(readFileSync(join(dir, 'api', 'persisted', 'holdout-runner.json'), 'utf8')).toBe(
      readFileSync(join(REPO_ROOT, 'tools/holdout-runner/persisted-documents.json'), 'utf8'),
    );
    bundleEntry(API_FUNCTION_ENTRIES.inboundHttp, join(dir, 'inbound'));
    // WP-720: the import entry, with the database CA bundle.
    bundleEntry(API_FUNCTION_ENTRIES.import, join(dir, 'import'));
    expect(existsSync(join(dir, 'import', 'certs', 'database-ca.pem'))).toBe(true);
    expect(existsSync(join(dir, 'api', 'persisted', 'web.json'))).toBe(true);
    expect(readFileSync(join(dir, 'api', 'persisted', 'cli.json'), 'utf8')).toBe(
      readFileSync(join(REPO_ROOT, 'apps/cli/persisted-documents.json'), 'utf8'),
    );
    // WP-820 AC6: the MCP server's manifest, at SPUR_MCP_PERSISTED_DOCUMENTS.
    expect(readFileSync(join(dir, 'api', 'persisted', 'mcp.json'), 'utf8')).toBe(
      readFileSync(join(REPO_ROOT, 'apps/mcp/persisted-documents.json'), 'utf8'),
    );
    for (const asset of ['api', 'inbound', 'import']) {
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE], {
        cwd: join(dir, asset),
        env: { PATH: process.env.PATH ?? '', AWS_EC2_METADATA_DISABLED: 'true', ...AWS_ENV },
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(JSON.parse(output.trim().split('\n').at(-1) ?? '{}')).toMatchObject({
        handler: 'function',
        wasmExists: true,
      });
    }
  }, 180_000);

  it('REQ-DB-007 P6 note 2 bundles migrate with its migrations and the CA file, and @spur/db finds them from the bundle', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'b606-bundle-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    bundleEntry(MIGRATE_FUNCTION_ENTRY, dir);
    expect(existsSync(join(dir, 'certs', 'database-ca.pem'))).toBe(true);
    // The handler loads without AWS access or any variable (it reads them on first invocation).
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE_HANDLER], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', AWS_EC2_METADATA_DISABLED: 'true' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(JSON.parse(output.trim().split('\n').at(-1) ?? '{}')).toEqual({ handler: 'function' });
    // @spur/db's defaultMigrationsDir looks in `../migrations/` from the bundled dist/index.js.
    expect(existsSync(join(dir, 'dist', '..', 'migrations', 'meta', '_journal.json'))).toBe(true);
    for (const file of MIGRATE_FUNCTION_ENTRY.files ?? []) {
      expect(existsSync(join(dir, file.to))).toBe(true);
    }
  }, 120_000);

  it('WP-820 deliverable 2 bundles the hosted MCP server and loads its handler without AWS access', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'b820-bundle-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    bundleEntry(MCP_FUNCTION_ENTRY, dir);
    // No QuickJS sandbox and no esbuild in the asset (scriptSandbox and compiles false).
    expect(existsSync(join(dir, 'dist', 'worker.js'))).toBe(false);
    expect(existsSync(join(dir, 'node_modules', 'esbuild'))).toBe(false);
    // The handler reads its configuration on the first invocation, not at load.
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE_HANDLER], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', AWS_EC2_METADATA_DISABLED: 'true' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(JSON.parse(output.trim().split('\n').at(-1) ?? '{}')).toEqual({ handler: 'function' });
  }, 120_000);

  it('REQ-API-006 a missing entry file fails the bundle, naming it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b602b-files-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const entry = {
      path: 'x.ts',
      scriptSandbox: false,
      compiles: false,
      files: [{ from: 'no/such.json', to: 'a.json' }],
    };
    expect(() => copyEntryFiles(entry, dir)).toThrow(/no\/such\.json is missing/);
  });
});
