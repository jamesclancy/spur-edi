import { randomBytes } from 'node:crypto';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BUNDLE_MAX_BYTES, isSecretKey, readBundleArchive } from '@spur/domain';
import { z } from 'zod';
import {
  createGraphQLClient,
  type Fetch,
  type GraphQLClient,
  graphqlEndpoint,
  RemoteError,
  secureUrl,
  UrlError,
  userErrorSchema,
  userErrorsFault,
} from './client.ts';
import {
  ApplyConfigImportMutation,
  CreateUploadMutation,
  ExportConfigMutation,
  PartnersByCodeQuery,
  PreviewConfigImportMutation,
  RunStatusQuery,
} from './documents.ts';

// `spur config pull | diff | push` (WP-607, section 16 "Operations": config promotion). Export
// from one environment, preview the diff in the next, apply with the diff hash the operator saw.
// Exit codes: 0 ok, 1 the API refused or the run failed, 2 usage.

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

export const CONFIG_USAGE = `Usage: spur config pull [--api <url>] [--all | --partner <code> ...] --out <file.zip>
       spur config diff [--api <url>] <file.zip> [--json]
       spur config push [--api <url>] <file.zip> (--expect-hash <hash> | --yes) [--no-wait]

Promotes configuration between environments through the GraphQL API (an admin API key).
pull exports a config bundle and saves it; diff uploads a bundle and prints the changes it
would make and their diff hash; push uploads, previews, and applies only when the previewed
hash is the one given (or with --yes after printing the diff), then waits for the import run.

Environment:
  SPUR_API_KEY   the API key (required; never a flag, so it stays out of shell history)
  SPUR_API_URL   the API URL when --api is not given; https unless the host is localhost

Exit codes: 0 ok, 1 the API refused, the hash differs or the run ended in error, 2 usage error.

Options:
  --api <url>            the API, such as https://api.example.com
  --all                  pull: every configuration entity (the default)
  --partner <code>       pull: a partner and what it uses; repeat for more
  --out <file.zip>       pull: where to write the bundle
  --force                pull: overwrite --out if it exists
  --json                 diff: print the diff as JSON
  --expect-hash <hash>   push: apply only if the target's diff hash is this one
  --yes                  push: apply the diff it prints without a hash
  --no-wait              push: print the run id once the apply is accepted
  -h, --help             show this help
`;

export interface ConfigIo {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd?: string;
  /** Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Defaults to the global fetch. */
  fetch?: Fetch;
  /** Between two looks at the import run. Default 1,000 ms. */
  pollMs?: number;
  /** Waits between two looks at the import run; tests inject one. Default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/** How long `push` waits for the import run before it gives up (REQ-API-009). */
export const WAIT_LIMIT_MS = 30 * 60_000;

class UsageError extends Error {}

const SECRET_PLACEHOLDER = '[secret]';
const REDACTED = '[redacted]';
/** The query string of any URL, where a presigned URL carries its signature. */
const URL_QUERY = /(https?:\/\/[^\s?#"']+)\?[^\s"']*/g;
/** Control characters but tab and newline, so server text cannot drive the terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Output that never carries the API key or a URL query string (REQ-SEC-003): every line the
 * command writes goes through it, server messages included.
 */
function redacting(io: ConfigIo, apiKey: string | undefined): Pick<ConfigIo, 'stdout' | 'stderr'> {
  const clean = (text: string) => {
    const masked = apiKey ? text.split(apiKey).join(REDACTED) : text;
    return masked.replace(URL_QUERY, `$1?${REDACTED}`).replace(CONTROL, '');
  };
  return {
    stdout: (text) => io.stdout(clean(text)),
    stderr: (text) => io.stderr(clean(text)),
  };
}

/** A copy of a JSON value with the value of every secret-named key shown as a placeholder. */
export function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSecretKey(key) ? SECRET_PLACEHOLDER : maskSecrets(item),
    ]),
  );
}

const OPTIONS = {
  api: { type: 'string' },
  all: { type: 'boolean' },
  partner: { type: 'string', multiple: true },
  out: { type: 'string' },
  force: { type: 'boolean' },
  json: { type: 'boolean' },
  'expect-hash': { type: 'string' },
  yes: { type: 'boolean' },
  'no-wait': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;

const ONLY: Record<string, readonly (keyof typeof OPTIONS)[]> = {
  pull: ['api', 'all', 'partner', 'out', 'force', 'help'],
  diff: ['api', 'json', 'help'],
  push: ['api', 'expect-hash', 'yes', 'no-wait', 'help'],
};

function parse(command: string, args: string[]): Values {
  let parsed: Values;
  try {
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const allowed = ONLY[command] ?? [];
  const stray = Object.keys(parsed.values).find((k) => !allowed.includes(k as never));
  if (stray !== undefined) throw new UsageError(`--${stray} does not go with ${command}`);
  return parsed;
}

interface Context {
  client: GraphQLClient;
  fetch: Fetch;
  out: Pick<ConfigIo, 'stdout' | 'stderr'>;
  cwd: string;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
}

/** Runs `spur config <command> ...` and returns the exit code. */
export async function configCommand(argv: string[], io: ConfigIo): Promise<number> {
  const [command, ...args] = argv;
  const env = io.env ?? process.env;
  const apiKey = env.SPUR_API_KEY?.trim() || undefined;
  const out = redacting(io, apiKey);
  try {
    if (command === undefined || command === '--help' || command === '-h') {
      (command === undefined ? out.stderr : out.stdout)(CONFIG_USAGE);
      return command === undefined ? EXIT_USAGE : EXIT_OK;
    }
    if (!(command in ONLY)) throw new UsageError(`unknown command config ${command}`);
    const { values, positionals } = parse(command, args);
    if (values.help) {
      out.stdout(CONFIG_USAGE);
      return EXIT_OK;
    }
    const cwd = io.cwd ?? process.cwd();
    const file = command === 'pull' ? undefined : await bundleFile(positionals, cwd);
    if (command === 'pull' && positionals.length > 0) {
      throw new UsageError('pull takes no file; use --out');
    }
    if (command === 'push' && (values['expect-hash'] === undefined) === (values.yes !== true)) {
      throw new UsageError('push needs exactly one of --expect-hash <hash> and --yes');
    }
    if (apiKey === undefined) throw new UsageError('set SPUR_API_KEY to an API key');
    const api = values.api ?? env.SPUR_API_URL;
    if (api === undefined || api === '')
      throw new UsageError('give --api <url> or set SPUR_API_URL');
    const fetch = io.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const ctx: Context = {
      client: createGraphQLClient(graphqlEndpoint(api), apiKey, fetch),
      fetch,
      out,
      cwd,
      pollMs: io.pollMs ?? 1000,
      sleep: io.sleep ?? sleep,
    };
    if (command === 'pull') return await pull(ctx, values);
    if (file === undefined) throw new UsageError('give one bundle file');
    if (command === 'diff') return await diff(ctx, file, values.json === true);
    return await push(ctx, file, values);
  } catch (error) {
    if (error instanceof UsageError || error instanceof UrlError) {
      out.stderr(`spur config: ${error.message}\n\n${CONFIG_USAGE}`);
      return EXIT_USAGE;
    }
    if (error instanceof RemoteError) {
      out.stderr(`spur config: ${error.code}: ${error.message.split('\n')[0]}\n`);
      return EXIT_FAILED;
    }
    const message = error instanceof Error ? error.message : String(error);
    out.stderr(`spur config: ${message.split('\n')[0]}\n`);
    return EXIT_USAGE;
  }
}

interface BundleFile {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
}

/** Reads and checks the bundle with the shared bundle format checks before any upload (WP-522). */
async function bundleFile(positionals: string[], cwd: string): Promise<BundleFile> {
  if (positionals.length !== 1) throw new UsageError('give one bundle file');
  const path = resolve(cwd, positionals[0] as string);
  const bytes = await readFile(path).catch(() => undefined);
  if (bytes === undefined) throw new UsageError(`cannot read ${path}`);
  if (bytes.byteLength > BUNDLE_MAX_BYTES) throw new UsageError(`${path} is too large`);
  const read = readBundleArchive(new Uint8Array(bytes));
  if (!read.ok) throw new UsageError(`${path} is not a config bundle: ${read.message}`);
  return { name: basename(path), bytes: new Uint8Array(bytes) };
}

const exportSchema = z.object({
  exportConfig: z.object({
    bundle: z
      .object({ id: z.string(), version: z.number().int(), downloadUrl: z.string() })
      .nullable(),
    errors: z.array(userErrorSchema),
  }),
});

const partnersSchema = z.object({
  partners: z.object({
    edges: z.array(z.object({ node: z.object({ id: z.string(), code: z.string() }) })),
  }),
});

async function partnerIds(client: GraphQLClient, codes: readonly string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const code of codes) {
    const found = await client.request(PartnersByCodeQuery, { search: code }, partnersSchema);
    const partner = found.partners.edges.find((e) => e.node.code === code);
    if (partner === undefined) throw new RemoteError('NOT_FOUND', `No partner has code ${code}`);
    ids.push(partner.node.id);
  }
  return ids;
}

async function pull(ctx: Context, values: Values['values']): Promise<number> {
  const codes = values.partner ?? [];
  if (values.all === true && codes.length > 0) {
    throw new UsageError('give --all or --partner, not both');
  }
  if (values.out === undefined) throw new UsageError('pull needs --out <file.zip>');
  const path = resolve(ctx.cwd, values.out);
  const exists = await access(path).then(
    () => true,
    () => false,
  );
  if (exists && values.force !== true) {
    throw new UsageError(`${path} exists; give --force to overwrite it`);
  }
  const scope =
    codes.length === 0 ? { all: true } : { partnerIds: await partnerIds(ctx.client, codes) };
  const result = await ctx.client.request(ExportConfigMutation, { scope }, exportSchema);
  const fault = userErrorsFault(result.exportConfig.errors);
  if (fault !== undefined) throw fault;
  const bundle = result.exportConfig.bundle;
  if (bundle === null) throw new RemoteError('INTERNAL', 'The API exported no bundle');
  const bytes = await download(ctx.fetch, bundle.downloadUrl);
  // The shared bundle checks (WP-522) before anything reaches --out.
  const read = readBundleArchive(bytes);
  if (!read.ok) throw new RemoteError('CONFIG_INVALID', `The downloaded bundle: ${read.message}`);
  await writeWhole(path, bytes);
  const counts = Object.entries(read.manifest.counts)
    .filter(([, n]) => Number(n) > 0)
    .map(([type, n]) => `${type} ${n}`)
    .join(', ');
  ctx.out.stdout(
    `bundle ${bundle.id} version ${bundle.version} written to ${path} (${counts || 'empty'})\n`,
  );
  return EXIT_OK;
}

/** Writes beside the target and renames, so --out is never left partial. */
async function writeWhole(path: string, bytes: Uint8Array): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString('hex')}.partial`;
  try {
    await writeFile(temp, bytes, { flag: 'wx' });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** A GET or PUT to a presigned URL; the URL is never printed, only what it is for. */
async function transfer(
  fetch: Fetch,
  raw: string,
  what: string,
  init: RequestInit,
): Promise<Response> {
  let url: URL;
  try {
    url = secureUrl(raw, what);
  } catch (error) {
    throw new RemoteError('INTERNAL', (error as Error).message);
  }
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'error' });
  } catch {
    throw new RemoteError('UNAVAILABLE', `${what} could not be reached`);
  }
  if (!response.ok) {
    throw new RemoteError('TRANSFER_FAILED', `${what} answered with status ${response.status}`);
  }
  return response;
}

const DOWNLOAD = 'the bundle download URL';
const tooLarge = () =>
  new RemoteError('TOO_LARGE', `${DOWNLOAD} sent more than ${BUNDLE_MAX_BYTES} bytes`);

/**
 * Downloads the bundle with the shared bundle size limit (BUNDLE_MAX_BYTES, WP-522): a stated
 * Content-Length over it is refused before reading, and the body is read with a running count
 * and cancelled once past it, so a missing or false Content-Length cannot get round it.
 */
async function download(fetch: Fetch, raw: string): Promise<Uint8Array> {
  const response = await transfer(fetch, raw, DOWNLOAD, { method: 'GET' });
  const stated = Number(response.headers.get('content-length') ?? Number.NaN);
  if (stated > BUNDLE_MAX_BYTES) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      throw new RemoteError('UNAVAILABLE', `${DOWNLOAD} broke off`);
    }
    if (next.done) break;
    size += next.value.byteLength;
    if (size > BUNDLE_MAX_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(next.value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const uploadSchema = z.object({
  createUpload: z.object({
    uploadKey: z.string().min(1),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
  }),
});

const changeSchema = z.object({
  entityType: z.string(),
  code: z.string(),
  action: z.enum(['CREATE', 'UPDATE', 'DELETE']),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
});
type Change = z.infer<typeof changeSchema>;

const previewSchema = z.object({
  previewConfigImport: z.object({
    diffHash: z.string().min(1),
    changes: z.array(changeSchema),
  }),
});
type Preview = z.infer<typeof previewSchema>['previewConfigImport'];

/** Uploads the bundle to a CONFIG_BUNDLE staging key and previews its import. */
async function uploadAndPreview(
  ctx: Context,
  file: BundleFile,
): Promise<{ uploadKey: string; preview: Preview }> {
  const upload = (
    await ctx.client.request(CreateUploadMutation, { filename: file.name }, uploadSchema)
  ).createUpload;
  const put = await transfer(ctx.fetch, upload.url, 'the upload URL', {
    method: 'PUT',
    headers: upload.headers,
    body: file.bytes,
  });
  await put.body?.cancel();
  const preview = await ctx.client.request(
    PreviewConfigImportMutation,
    { uploadKey: upload.uploadKey },
    previewSchema,
  );
  return { uploadKey: upload.uploadKey, preview: preview.previewConfigImport };
}

const MARK: Record<Change['action'], string> = { CREATE: '+', UPDATE: '~', DELETE: '-' };

/** The changes grouped by entity type, then the count and the diff hash. */
function printDiff(ctx: Context, preview: Preview, json: boolean): void {
  if (json) {
    const changes = preview.changes.map((c) => ({
      ...c,
      before: maskSecrets(c.before ?? null),
      after: maskSecrets(c.after ?? null),
    }));
    ctx.out.stdout(`${JSON.stringify({ diffHash: preview.diffHash, changes }, null, 2)}\n`);
    return;
  }
  const byType = new Map<string, Change[]>();
  for (const change of preview.changes) {
    byType.set(change.entityType, [...(byType.get(change.entityType) ?? []), change]);
  }
  const lines: string[] = [];
  for (const [type, changes] of byType) {
    lines.push(type);
    for (const c of changes)
      lines.push(`  ${MARK[c.action]} ${c.code} (${c.action.toLowerCase()})`);
  }
  const n = preview.changes.length;
  lines.push(`${n === 0 ? 'No changes' : `${n} change${n === 1 ? '' : 's'}`}`);
  lines.push(`diff hash: ${preview.diffHash}`);
  ctx.out.stdout(`${lines.join('\n')}\n`);
}

async function diff(ctx: Context, file: BundleFile, json: boolean): Promise<number> {
  const { preview } = await uploadAndPreview(ctx, file);
  printDiff(ctx, preview, json);
  return EXIT_OK;
}

const runSchema = z.object({
  id: z.string(),
  status: z.enum(['RUNNING', 'OK', 'ERROR']),
});
const applySchema = z.object({
  applyConfigImport: z.object({
    run: runSchema.nullable(),
    errors: z.array(userErrorSchema),
  }),
});
const runStatusSchema = z.object({ run: runSchema.nullable() });

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function push(ctx: Context, file: BundleFile, values: Values['values']): Promise<number> {
  const { uploadKey, preview } = await uploadAndPreview(ctx, file);
  printDiff(ctx, preview, false);
  const expected = values['expect-hash'];
  if (expected !== undefined && expected !== preview.diffHash) {
    // Section 16, Q-338: the target changed since the operator's diff, or it is the wrong file.
    ctx.out.stderr(
      `spur config: the target's diff hash is ${preview.diffHash}, not ${expected}; nothing applied\n`,
    );
    return EXIT_FAILED;
  }
  const applied = (
    await ctx.client.request(
      ApplyConfigImportMutation,
      { uploadKey, expectedDiffHash: preview.diffHash },
      applySchema,
    )
  ).applyConfigImport;
  const fault = userErrorsFault(applied.errors);
  if (fault !== undefined) throw fault;
  if (applied.run === null) {
    throw new RemoteError('INTERNAL', 'The API accepted the import without a run');
  }
  let run: z.infer<typeof runSchema> = applied.run;
  ctx.out.stdout(`run ${run.id} accepted\n`);
  if (values['no-wait'] === true) return EXIT_OK;
  // REQ-API-009: the import is a run; poll it until it ends, for at most WAIT_LIMIT_MS.
  let waited = 0;
  while (run.status === 'RUNNING') {
    if (waited >= WAIT_LIMIT_MS) {
      throw new RemoteError('TIMEOUT', `run ${run.id} is still running; see the console`);
    }
    await ctx.sleep(ctx.pollMs);
    waited += ctx.pollMs;
    const { run: next } = await ctx.client.request(RunStatusQuery, { id: run.id }, runStatusSchema);
    if (next === null) throw new RemoteError('NOT_FOUND', `run ${run.id} is not visible`);
    run = next;
  }
  ctx.out.stdout(`run ${run.id} ended ${run.status.toLowerCase()}\n`);
  return run.status === 'OK' ? EXIT_OK : EXIT_FAILED;
}
