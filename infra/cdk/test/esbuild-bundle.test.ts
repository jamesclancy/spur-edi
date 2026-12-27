import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { App, Stack } from 'aws-cdk-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import { SpurFunction } from '../src/constructs/spur-function.ts';
import {
  type BundledEntry,
  bundleEntryWithInputs,
  ESBUILD_LAMBDA_BINARY,
  esbuildPackages,
  type FunctionEntry,
  REPO_ROOT,
} from '../src/functions/bundle.ts';
import { ESBUILD_STUB_MESSAGE } from '../src/functions/esbuild-stub.ts';
import { apiEntryFor } from '../src/stacks/api-stack.ts';
import { BUNDLED_ENTRIES } from '../src/stacks/entries.ts';
import { PROBE_ENV } from './bundle-env.ts';
import { DUMMY_ACCOUNTS, ENVIRONMENT_NAMES, stubFunctionCode, synthEnvironment } from './synth.ts';

/**
 * The entries that compile mappings (WP-608k deliverable 1, audited by call site):
 * `apps/api/src/sources/mappings.ts` (api) and `bundle-recompile.ts` (import, and migrate's
 * `recompile-mappings` from WP-721, deliverable 6).
 */
const EXPECTED_COMPILING = ['api', 'api (holdout runner)', 'import', 'migrate'];

/**
 * `compileMapping` is about 7 KB of `compile.js` in a bundle; tree-shaken away, only its esbuild
 * import line (about 120 bytes) is left. So the bytes it keeps tell which bundles can compile.
 */
const COMPILER_KEPT_BYTES = 1024;
const COMPILE_MODULE = 'packages/script-runtime/dist/compile.js';

// Measured on 2026-12-27 (x64 host, esbuild 0.28.2), unzipped: api 28,133,205 bytes, api (holdout
// runner) 28,138,358, import 27,277,233, migrate 19,675,683; esbuild with its arm64 binary
// 10,392,156 of each.
// Budget: the largest plus 25 %.
const MEASURED_COMPILING_BYTES = 28_138_358;
const SIZE_BUDGET_BYTES = Math.round(MEASURED_COMPILING_BYTES * 1.25);
const LAMBDA_UNZIPPED_LIMIT = 250 * 1024 * 1024;
const ESBUILD_BUDGET_BYTES = 20 * 1024 * 1024;

const MAPPING = join(REPO_ROOT, 'infra/cdk/test/fixtures/minimal-mapping.ts.fixture');
const PROBE_PATH = 'infra/cdk/test/fixtures/esbuild-probe.ts';
const ON_LAMBDA_PLATFORM = process.platform === 'linux' && process.arch === 'arm64';
const EM_AARCH64 = 183;

let root: string;
const bundles = new Map<string, BundledEntry>();
const saved: Record<string, string | undefined> = {};

const slug = (name: string): string => name.replace(/[^a-z0-9]+/g, '-');

/** Every file size under `dir`, summed: the asset's unzipped size. */
function sizeOf(dir: string): number {
  let total = 0;
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) total += statSync(join(file.parentPath, file.name)).size;
  }
  return total;
}

/**
 * The guard (WP-608k deliverable 4): a bundle that reaches `@spur/script-runtime` must not inline
 * esbuild, and keeps `compileMapping` exactly when its entry says `compiles`.
 */
function guardFailures(name: string, entry: FunctionEntry, bundled: BundledEntry): string[] {
  const inputs = Object.keys(bundled.metafile.inputs);
  if (!inputs.some((file) => file.startsWith('packages/script-runtime/'))) return [];
  const failures: string[] = [];
  const inlined = inputs.filter((file) => /(^|\/)node_modules\/esbuild\//.test(file));
  if (inlined.length > 0) failures.push(`${name}: inlines esbuild (${inlined[0]})`);
  const output = readFileSync(join(bundled.dir, 'dist', 'index.js'), 'utf8');
  if (output.includes('esbuild JavaScript API cannot be bundled')) {
    failures.push(`${name}: its output holds esbuild's "cannot be bundled" check`);
  }
  const index = Object.values(bundled.metafile.outputs).find((o) => o.entryPoint === entry.path);
  const kept = index?.inputs[COMPILE_MODULE]?.bytesInOutput ?? 0;
  if (kept >= COMPILER_KEPT_BYTES !== entry.compiles) {
    failures.push(
      `${name}: ${kept >= COMPILER_KEPT_BYTES ? 'calls' : 'does not call'} compileMapping ` +
        `but its entry has compiles: ${entry.compiles}`,
    );
  }
  return failures;
}

/** Entries a synth used that the list does not hold (deliverable 4, second assertion). */
function unlistedEntries(used: readonly FunctionEntry[]): FunctionEntry[] {
  const listed = Object.values(BUNDLED_ENTRIES);
  return used.filter((entry) => !listed.some((known) => isDeepStrictEqual(known, entry)));
}

/** Bundles the probe with a compiling or non-compiling entry's options into `dist/probe.js`. */
function addProbe(assetDir: string, compiles: boolean): void {
  const probeRoot = join(root, `probe-${compiles}`);
  if (!existsSync(probeRoot)) {
    bundleEntryWithInputs(
      { path: PROBE_PATH, scriptSandbox: false, compiles },
      probeRoot,
      // The probe resolves esbuild as the api entry does: from @spur/script-runtime.
      () => esbuildPackages(join(REPO_ROOT, apiEntryFor('prod').path)),
    );
  }
  copyFileSync(join(probeRoot, 'dist', 'index.js'), join(assetDir, 'dist', 'probe.js'));
}

interface ProbeResult {
  handler: string;
  esbuild: string | null;
  ok: boolean;
  scriptLength?: number;
  error?: string;
  cause?: string;
}

function runProbe(assetDir: string): ProbeResult {
  const output = execFileSync(process.execPath, ['dist/probe.js', MAPPING], {
    cwd: assetDir,
    env: PROBE_ENV,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as ProbeResult;
}

/** A copy of an asset in a new temp folder outside the repository, file modes kept. */
function copyAsset(name: string, suffix: string): string {
  const dir = join(root, `copy-${slug(name)}-${suffix}`);
  cpSync(bundles.get(name)?.dir ?? '', dir, { recursive: true });
  return dir;
}

const compilingNames = Object.entries(BUNDLED_ENTRIES)
  .filter(([, entry]) => entry.compiles)
  .map(([name]) => name);
const otherNames = Object.keys(BUNDLED_ENTRIES).filter((name) => !compilingNames.includes(name));

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'b608k-esbuild-')));
  // AC6: no registry access while bundling; any download would fail through this proxy.
  for (const [key, value] of Object.entries({
    npm_config_offline: 'true',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
  })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  for (const [name, entry] of Object.entries(BUNDLED_ENTRIES)) {
    bundles.set(name, bundleEntryWithInputs(entry, join(root, slug(name))));
  }
}, 600_000);

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

describe('WP-608k esbuild in the bundles of the functions that compile', () => {
  it('REQ-ARC-005 AC5 the entries carrying esbuild are exactly api (both forms), import and migrate', () => {
    expect(compilingNames.sort()).toEqual([...EXPECTED_COMPILING].sort());
    for (const name of compilingNames) {
      const dir = bundles.get(name)?.dir ?? '';
      expect(existsSync(join(dir, 'node_modules', 'esbuild', 'lib', 'main.js')), name).toBe(true);
      expect(existsSync(join(dir, 'node_modules', ESBUILD_LAMBDA_BINARY, 'bin', 'esbuild'))).toBe(
        true,
      );
      // Not the host's binary that esbuild's install script may have put in its own bin/.
      expect(existsSync(join(dir, 'node_modules', 'esbuild', 'bin')), name).toBe(false);
    }
  });

  it.each(EXPECTED_COMPILING)(
    'REQ-SCR-001 REQ-ARC-005 AC1 %s ships the linux-arm64 esbuild binary of the same version',
    (name) => {
      const modules = join(bundles.get(name)?.dir ?? '', 'node_modules');
      const manifest = (pkg: string) =>
        JSON.parse(readFileSync(join(modules, pkg, 'package.json'), 'utf8')) as {
          version: string;
          os?: string[];
          cpu?: string[];
        };
      const binaryPackage = manifest(ESBUILD_LAMBDA_BINARY);
      expect(binaryPackage.os).toEqual(['linux']);
      expect(binaryPackage.cpu).toEqual(['arm64']);
      expect(binaryPackage.version).toBe(manifest('esbuild').version);
      const binary = join(modules, ESBUILD_LAMBDA_BINARY, 'bin', 'esbuild');
      const header = readFileSync(binary).subarray(0, 20);
      expect(header.subarray(0, 4).toString('latin1')).toBe('\x7fELF');
      expect(header[4]).toBe(2); // ELFCLASS64
      expect(header.readUInt16LE(18)).toBe(EM_AARCH64);
      expect(statSync(binary).mode & 0o111).not.toBe(0);
    },
  );

  it.runIf(ON_LAMBDA_PLATFORM).each(EXPECTED_COMPILING)(
    'REQ-SCR-001 REQ-ARC-005 AC1 (linux-arm64 host) %s compiles a mapping from its asset outside the repository with the shipped binary',
    (name) => {
      const dir = copyAsset(name, 'arm64');
      addProbe(dir, true);
      const result = runProbe(dir);
      expect(result).toMatchObject({ handler: 'function', ok: true });
      expect(result.scriptLength).toBeGreaterThan(0);
      expect(result.esbuild?.startsWith(`${dir}/node_modules/esbuild/`)).toBe(true);
    },
    120_000,
  );

  it.skipIf(ON_LAMBDA_PLATFORM).each(EXPECTED_COMPILING)(
    'REQ-SCR-001 REQ-ARC-005 AC1 (other host) %s compiles a mapping from its asset outside the repository with the host binary of the same version beside the shipped one',
    (name) => {
      const dir = copyAsset(name, 'host');
      const esbuildRoot = join(dir, 'node_modules', 'esbuild');
      const hostPackage = `@esbuild/${process.platform}-${process.arch}`;
      const installed = createRequire(
        join(esbuildPackages(join(REPO_ROOT, apiEntryFor('prod').path))[0][1], 'package.json'),
      ).resolve(`${hostPackage}/package.json`);
      const version = (file: string) =>
        (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
      expect(version(installed)).toBe(version(join(esbuildRoot, 'package.json')));
      cpSync(dirname(realpathSync(installed)), join(dir, 'node_modules', hostPackage), {
        recursive: true,
        dereference: true,
      });
      addProbe(dir, true);
      const result = runProbe(dir);
      expect(result).toMatchObject({ handler: 'function', ok: true });
      expect(result.scriptLength).toBeGreaterThan(0);
      expect(relative(dir, result.esbuild ?? '/')).toBe(
        join('node_modules', 'esbuild', 'lib', 'main.js'),
      );
    },
    120_000,
  );

  it.each(EXPECTED_COMPILING)(
    'WP-602 AC2 %s stays inside the Lambda size limit and its budget',
    (name) => {
      const dir = bundles.get(name)?.dir ?? '';
      const total = sizeOf(dir);
      const esbuild =
        sizeOf(join(dir, 'node_modules', 'esbuild')) +
        sizeOf(join(dir, 'node_modules', '@esbuild'));
      expect(total).toBeLessThan(LAMBDA_UNZIPPED_LIMIT);
      expect(total).toBeLessThan(SIZE_BUDGET_BYTES);
      expect(esbuild).toBeLessThanOrEqual(ESBUILD_BUDGET_BYTES);
    },
  );

  it('REQ-ARC-005 AC3 entries that do not compile carry no esbuild package or binary', () => {
    expect(otherNames.length).toBeGreaterThan(0);
    for (const name of otherNames) {
      const modules = join(bundles.get(name)?.dir ?? '', 'node_modules');
      expect(existsSync(join(modules, 'esbuild')), name).toBe(false);
      expect(existsSync(join(modules, '@esbuild')), name).toBe(false);
    }
  });

  it('REQ-SCR-001 AC3 a compile in a function that does not compile fails with the stub message, not esbuild bundling error', () => {
    const dir = copyAsset('process', 'stub');
    addProbe(dir, false);
    const result = runProbe(dir);
    expect(result.handler).toBe('function');
    expect(result.esbuild).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.cause).toBe(ESBUILD_STUB_MESSAGE);
    expect(result.cause).not.toMatch(/cannot be bundled/);
  }, 120_000);

  it('REQ-ARC-005 AC4 no bundle that reaches script-runtime inlines esbuild, and each keeps compileMapping only when it compiles', () => {
    const failures = [...bundles].flatMap(([name, bundled]) =>
      guardFailures(name, BUNDLED_ENTRIES[name] as FunctionEntry, bundled),
    );
    expect(failures).toEqual([]);
  });

  it('REQ-ARC-005 AC4 the guard fails naming api when a test-local copy of its entry has compiles off', () => {
    const entry = { ...apiEntryFor('prod'), compiles: false };
    const bundled = bundleEntryWithInputs(entry, join(root, 'api-compiles-off'));
    expect(guardFailures('api', entry, bundled)).toEqual([
      'api: calls compileMapping but its entry has compiles: false',
    ]);
  }, 120_000);

  it('REQ-ARC-005 AC4 the guard fails naming an entry whose bundle inlines esbuild', () => {
    const name = 'api';
    const bundled = bundles.get(name) as BundledEntry;
    const inlined: BundledEntry = {
      dir: bundled.dir,
      metafile: {
        ...bundled.metafile,
        inputs: {
          ...bundled.metafile.inputs,
          'node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js': {
            bytes: 1,
            imports: [],
          },
        },
      },
    };
    expect(guardFailures(name, apiEntryFor('prod'), inlined)).toEqual([
      'api: inlines esbuild (node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js)',
    ]);
  });

  it.each(ENVIRONMENT_NAMES)(
    'REQ-ARC-005 AC4 every function and task synthesized for %s uses an entry of the list',
    (env) => {
      const { entries, taskEntries } = synthEnvironment(env);
      expect(taskEntries.length).toBe(1);
      expect(unlistedEntries([...entries, ...taskEntries])).toEqual([]);
    },
  );

  it('REQ-ARC-005 AC4 a synthesized function whose entry is not in the list is caught', () => {
    const used: FunctionEntry[] = [];
    const app = new App({ outdir: join(root, 'stray-app') });
    const config = loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test });
    const stack = new Stack(app, 'stray', {
      env: { account: config.account, region: config.region },
    });
    const stray: FunctionEntry = {
      path: 'apps/worker/src/lambda/stray.ts',
      scriptSandbox: false,
      compiles: false,
    };
    new SpurFunction(stack, 'Stray', {
      config,
      name: 'stray',
      description: 'stray',
      entry: stray,
      code: (entry) => {
        used.push(entry);
        return stubFunctionCode(entry);
      },
      size: { memoryMiB: 128, timeoutSeconds: 3 },
      environment: {
        SPUR_RUNTIME: 'aws',
        SPUR_AWS_REGION: config.region,
        SPUR_FIREHOSE_STREAM: 's',
      },
    });
    app.synth();
    expect(unlistedEntries(used)).toEqual([stray]);
  });

  it('REQ-ARC-005 AC6 a missing linux-arm64 package fails the bundle naming it and the supportedArchitectures fix', () => {
    const tree = join(root, 'no-arm64');
    const runtime = join(tree, 'node_modules', '@spur', 'script-runtime');
    const esbuild = join(runtime, 'node_modules', 'esbuild');
    mkdirSync(join(esbuild, 'lib'), { recursive: true });
    writeFileSync(
      join(runtime, 'package.json'),
      JSON.stringify({ name: '@spur/script-runtime', main: 'index.js' }),
    );
    writeFileSync(join(runtime, 'index.js'), '');
    writeFileSync(
      join(esbuild, 'package.json'),
      JSON.stringify({ name: 'esbuild', version: '0.28.2', main: 'lib/main.js' }),
    );
    writeFileSync(join(esbuild, 'lib', 'main.js'), '');
    writeFileSync(join(tree, 'entry.js'), '');
    const fromTree = () => esbuildPackages(join(tree, 'entry.js'));
    const out = join(root, 'no-arm64-out');
    expect(() => bundleEntryWithInputs(apiEntryFor('prod'), out, fromTree)).toThrow(
      /@esbuild\/linux-arm64 is not installed.*supportedArchitectures/s,
    );
    expect(existsSync(out)).toBe(false);
    // A binary package of another version is refused too.
    const binary = join(runtime, 'node_modules', '@esbuild', 'linux-arm64');
    mkdirSync(binary, { recursive: true });
    writeFileSync(
      join(binary, 'package.json'),
      JSON.stringify({ name: '@esbuild/linux-arm64', version: '0.0.1' }),
    );
    expect(fromTree).toThrow(/@esbuild\/linux-arm64 0\.0\.1 does not match esbuild 0\.28\.2/);
  });
});
