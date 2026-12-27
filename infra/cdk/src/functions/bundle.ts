import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Code } from 'aws-cdk-lib/aws-lambda';
import { buildSync, type Metafile } from 'esbuild';

/** The repository root, from `infra/cdk/src/functions/`. */
export const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/** The file the Lambda runtime loads: `dist/index.js`, ESM through the asset's package.json. */
export const BUNDLE_HANDLER = 'dist/index.handler';

// Q-782: Amazon Trust Services roots plus the RDS global bundle, in one committed file.
/**
 * The CA bundle of the functions that connect to Aurora (`api`, `migrate`; P6 note 2), as
 * `SPUR_DATABASE_CA_FILE` and so `sslrootcert` with `sslmode=verify-full`. node-postgres then
 * trusts only this file, so it holds both chains (Q-782): the Amazon Trust Services roots 1 to 4
 * (https://www.amazontrust.com/repository/), for RDS Proxy's ACM certificate, then the Amazon RDS
 * global bundle (https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem), for the
 * cluster writer. Public certificates only.
 */
export const DATABASE_CA_FILE = {
  from: 'infra/cdk/certs/database-ca.pem',
  to: 'certs/database-ca.pem',
} as const;

/** Where `DATABASE_CA_FILE` sits in a function (`/var/task`). */
export const DATABASE_CA_PATH = `/var/task/${DATABASE_CA_FILE.to}`;

export interface FunctionEntry {
  /** The entry file, relative to the repository root. */
  readonly path: string;
  /** True when the entry runs mapping scripts, so the bundle needs the QuickJS sandbox files. */
  readonly scriptSandbox: boolean;
  /**
   * True when the entry runs `compileMapping` (WP-608k): its asset ships the `esbuild` package and
   * the `@esbuild/linux-arm64` binary, and esbuild stays out of the bundle. False: the bundle gets
   * `ESBUILD_STUB` in place of esbuild (Q-927), and the asset holds no esbuild at all.
   */
  readonly compiles: boolean;
  /**
   * Files copied into the asset beside the bundle, `from` relative to the repository root and
   * `to` relative to the asset (the function's `/var/task`), such as the API's persisted-document
   * manifest (REQ-API-006). A missing file fails the bundle.
   */
  readonly files?: readonly { readonly from: string; readonly to: string }[];
}

/** Makes a function's code from its entry: the esbuild bundle, or a stub in tests. */
export type FunctionCodeFactory = (entry: FunctionEntry) => Code;

/**
 * Native addons that ssh2 loads inside try/catch and falls back from (cpu-features, its own
 * sshcrypto.node). Left out of the bundle, they fail to load and ssh2 uses its JavaScript path.
 */
const OPTIONAL_NATIVE = ['cpu-features', '*.node'];

/**
 * CommonJS dependencies call `require` for Node built-ins and read `__dirname`; ESM output has
 * neither. `require` is defined by the banner; the two free variables are renamed by `define`
 * to the banner's names, so no bundled module's own binding can clash with them.
 */
const CJS_SHIM = [
  "import { createRequire as __spurCreateRequire } from 'node:module';",
  "import { fileURLToPath as __spurFileUrlToPath } from 'node:url';",
  "import { dirname as __spurDirnameOf } from 'node:path';",
  'const require = __spurCreateRequire(import.meta.url);',
  'const __spurFilename = __spurFileUrlToPath(import.meta.url);',
  'const __spurDirname = __spurDirnameOf(__spurFilename);',
].join(' ');

/** The root directory of the package that contains `file` (the nearest package.json). */
function packageRootOf(file: string, name: string): string {
  let dir = dirname(file);
  while (dir !== parse(dir).root) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: string;
      };
      if (manifest.name === name) return realpathSync(dir);
    } catch {
      // no package.json here; keep walking up
    }
    dir = dirname(dir);
  }
  throw new Error(`package ${name} not found above ${file}`);
}

/**
 * The QuickJS sandbox needs two files next to the bundle (ADR-004, WP-202): the worker thread
 * entry `worker.js`, which `createQuickJsRuntime` loads relative to its own module, and the
 * WebAssembly binary, which it finds with `require.resolve` from `quickjs-emscripten`. The
 * worker is bundled as a second entry; the two packages are copied into `node_modules`.
 */
function sandboxFiles(entryFile: string): { worker: string; packages: [string, string][] } {
  const fromEntry = createRequire(entryFile);
  const runtimeIndex = fromEntry.resolve('@spur/script-runtime');
  const worker = join(dirname(runtimeIndex), 'sandbox', 'worker.js');
  const quickjsMain = createRequire(runtimeIndex).resolve('quickjs-emscripten');
  const quickjs = packageRootOf(quickjsMain, 'quickjs-emscripten');
  const wasmName = '@jitl/quickjs-wasmfile-release-asyncify';
  const wasm = packageRootOf(createRequire(quickjsMain).resolve(`${wasmName}/wasm`), wasmName);
  return {
    worker,
    packages: [
      ['quickjs-emscripten', quickjs],
      [wasmName, wasm],
    ],
  };
}

/** The platform package of esbuild's binary for the functions (`Architecture.ARM_64`, Linux). */
export const ESBUILD_LAMBDA_BINARY = '@esbuild/linux-arm64';

/**
 * What non-compiling entries get in place of esbuild (Q-927): a module whose exports throw, so
 * their handlers load as before with no esbuild code, package or binary in the asset.
 */
export const ESBUILD_STUB = fileURLToPath(new URL('./esbuild-stub.ts', import.meta.url));

/** The two packages a compiling entry ships: `[name, installed directory]`, esbuild first. */
export type EsbuildPackages = [[string, string], [string, string]];

/**
 * The package `name` as Node would find it from `dir` through the `node_modules` folders above it,
 * but without `NODE_PATH` or global folders: pnpm's bin shims set `NODE_PATH` to its hoisted
 * store, which would find a binary package that is not esbuild's own.
 */
function packageAbove(dir: string, name: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    const candidate =
      basename(at) === 'node_modules' ? join(at, name) : join(at, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (at === parse(at).root) return undefined;
  }
}

function versionOf(dir: string): string {
  return (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string })
    .version;
}

/**
 * The installed `esbuild` (as `@spur/script-runtime` resolves it from `fromFile`, so the lockfile's
 * version) and its `@esbuild/linux-arm64` of the same version. Reads only `node_modules`: nothing
 * is downloaded (REQ-ARC-005). A missing or mismatched binary package is an error naming it.
 */
export function esbuildPackages(fromFile: string): EsbuildPackages {
  const runtimeIndex = createRequire(fromFile).resolve('@spur/script-runtime');
  const esbuild = packageRootOf(createRequire(runtimeIndex).resolve('esbuild'), 'esbuild');
  const binary = packageAbove(esbuild, ESBUILD_LAMBDA_BINARY);
  if (binary === undefined) {
    throw new Error(
      `${ESBUILD_LAMBDA_BINARY} is not installed beside ${esbuild}; the functions that compile ` +
        'mappings need it. Keep supportedArchitectures (os: current, linux; cpu: current, arm64) ' +
        'in pnpm-workspace.yaml and run pnpm install (Q-926).',
    );
  }
  if (versionOf(binary) !== versionOf(esbuild)) {
    throw new Error(
      `${ESBUILD_LAMBDA_BINARY} ${versionOf(binary)} does not match esbuild ${versionOf(esbuild)}; ` +
        'run pnpm install.',
    );
  }
  return [
    ['esbuild', esbuild],
    [ESBUILD_LAMBDA_BINARY, binary],
  ];
}

/**
 * The run-time files of the `esbuild` package: `lib/main.js` and its manifest and licence. Its
 * `bin/esbuild` (which the install script may have replaced with the host's binary), `install.js`
 * and nested `node_modules` stay out; the binary comes from `@esbuild/linux-arm64`.
 */
export function isEsbuildRuntimeFile(root: string): (path: string) => boolean {
  return (path) => {
    const rel = relative(root, path).split(sep);
    if (rel[0] === 'bin' || rel[0] === 'node_modules' || rel[0] === 'install.js') return false;
    return isRuntimeFile(path);
  };
}

/** One bundled entry: its asset directory and the files esbuild bundled (`metafile.inputs`). */
export interface BundledEntry {
  readonly dir: string;
  readonly metafile: Metafile;
}

/**
 * Bundles one entry with esbuild into a new directory, offline (REQ-ARC-005): Node.js 24, ESM,
 * every dependency inside the bundle (the AWS SDK too, so the deployed version is the tested
 * one). Workspace packages resolve to their `dist`, so their build must have run.
 *
 * The asset's package.json makes `dist/*.js` ESM and is also the `../package.json` that
 * ssh2-sftp-client reads its version from when it loads.
 */
export function bundleEntry(entry: FunctionEntry, outRoot?: string): string {
  return bundleEntryWithInputs(entry, outRoot).dir;
}

/**
 * `bundleEntry`, also returning esbuild's metafile. esbuild refuses to run bundled, so an entry
 * that compiles keeps it external and ships it with its arm64 binary (WP-608k); any other entry
 * gets `ESBUILD_STUB` (Q-927).
 */
export function bundleEntryWithInputs(
  entry: FunctionEntry,
  outRoot?: string,
  resolveEsbuild: (fromFile: string) => EsbuildPackages = esbuildPackages,
): BundledEntry {
  const entryFile = join(REPO_ROOT, entry.path);
  // Before the directory is made, so a missing file leaves nothing in the temp dir.
  checkEntryFiles(entry);
  const esbuild = entry.compiles ? resolveEsbuild(entryFile) : undefined;
  const assetDir = outRoot ?? mkdtempSync(join(tmpdir(), 'spur-lambda-'));
  const sandbox = entry.scriptSandbox ? sandboxFiles(entryFile) : undefined;
  const { metafile } = buildSync({
    entryPoints: { index: entryFile, ...(sandbox === undefined ? {} : { worker: sandbox.worker }) },
    outdir: join(assetDir, 'dist'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: esbuild === undefined ? OPTIONAL_NATIVE : [...OPTIONAL_NATIVE, 'esbuild'],
    ...(esbuild === undefined ? { alias: { esbuild: ESBUILD_STUB } } : {}),
    banner: { js: CJS_SHIM },
    define: { __dirname: '__spurDirname', __filename: '__spurFilename' },
    legalComments: 'none',
    logLevel: 'error',
    absWorkingDir: REPO_ROOT,
    metafile: true,
  });
  writeFileSync(
    join(assetDir, 'package.json'),
    `${JSON.stringify({ name: 'spur-function', version: '0.0.0', private: true, type: 'module' })}\n`,
  );
  copyEntryFiles(entry, assetDir);
  for (const [name, source] of sandbox?.packages ?? []) {
    const target = join(assetDir, 'node_modules', name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, dereference: true, filter: isRuntimeFile });
  }
  for (const [name, source] of esbuild ?? []) {
    const target = join(assetDir, 'node_modules', name);
    mkdirSync(dirname(target), { recursive: true });
    // cpSync keeps the file mode, so the binary stays executable.
    cpSync(source, target, {
      recursive: true,
      dereference: true,
      filter: name === 'esbuild' ? isEsbuildRuntimeFile(source) : isRuntimeFile,
    });
  }
  return { dir: assetDir, metafile: metafile as Metafile };
}

/** Copies an entry's `files` into its asset directory; a missing file is an error naming it. */
export function copyEntryFiles(entry: FunctionEntry, assetDir: string, root = REPO_ROOT): void {
  checkEntryFiles(entry, root);
  for (const file of entry.files ?? []) {
    const from = join(root, file.from);
    const target = join(assetDir, file.to);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(from, target);
  }
}

function checkEntryFiles(entry: FunctionEntry, root = REPO_ROOT): void {
  for (const file of entry.files ?? []) {
    if (!existsSync(join(root, file.from))) {
      throw new Error(`${entry.path}: ${file.from} is missing; build it before synth`);
    }
  }
}

/** Type declarations, source maps and READMEs are not needed at run time; licences stay. */
export function isRuntimeFile(path: string): boolean {
  return !/(\.d\.[cm]?ts|\.map)$|(^|[/\\])README[^/\\]*$/i.test(path);
}

/** One bundle per entry and process: every environment of one synth shares it. */
const bundles = new Map<string, string>();

/** The real function code: the esbuild bundle of the entry (WP-602 deliverable 2). */
export const bundledFunctionCode: FunctionCodeFactory = (entry) => {
  let dir = bundles.get(entry.path);
  if (dir === undefined) {
    dir = bundleEntry(entry);
    bundles.set(entry.path, dir);
  }
  return Code.fromAsset(dir);
};

/**
 * Deletes the bundle directories made in this process. Synth copies each asset into the cloud
 * assembly, so `bin/spur.ts` calls this after `app.synth()` to leave nothing in the temp dir.
 */
export function removeBundles(): void {
  for (const dir of bundles.values()) rmSync(dir, { recursive: true, force: true });
  bundles.clear();
}
