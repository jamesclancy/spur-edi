import { Readable } from 'node:stream';
import { type ChannelRegistry, checkFilename } from '@spur/channels';
import {
  asDocumentJob,
  childId,
  type DocumentJob,
  type Editype,
  isSpurError,
  SpurError,
} from '@spur/domain';
import type {
  Artifact,
  ArtifactBlobRef,
  ArtifactError,
  CompiledConfig,
  CompiledRoute,
  ConfigSnapshots,
  JobQueue,
} from '@spur/ports';
import { readCdxRecord } from '../cdx/index.ts';
import { contentTypeOf } from '../content-types.ts';
import { nameOf } from '../deliver/name.ts';
import { ATTEMPT_LIMIT, createQueueHandler, toArtifactError } from '../handler.ts';
import type { LogSink } from '../logging.ts';
import type { IssueDetail } from '../parse/issues.ts';
import { readAll } from '../read-all.ts';
import { createReceiveSink } from '../receive/index.ts';
import { STAGE_DEFINITIONS } from '../registry.ts';
import { sniffEditype } from '../sniff.ts';
import type { EngineAdapters, EngineDeps } from '../types.ts';
import { type SampleIssue, sampleIssue } from './validate.ts';

export * from './validate.ts';

/** Most bytes of one output `preview` carries (WP-504c); the rest is cut off. */
export const DRY_RUN_PREVIEW_BYTES = 64 * 1024;

/** Most process jobs one dry run handles, so a stage that requeues forever still ends. */
export const DRY_RUN_MAX_JOBS = 10_000;

/**
 * What a dry run may touch. `snapshots` is only read. Every write goes to `scratch`, which the
 * caller makes fresh for the call and throws away afterwards; its tracking store and blob store
 * must be empty. The dry run brings its own job queue, so no job reaches a real queue.
 */
export interface DryRunDeps {
  /** The tenant's config snapshots; the dry run reads the current one and publishes nothing. */
  snapshots: Pick<ConfigSnapshots, 'current'>;
  /**
   * Fresh, empty stores and the read-only ports the stages use: `secrets` (envelope passwords) and
   * `scripts` (the mapping sandbox) may be the real ones, since a stage only reads secrets and the
   * sandbox keeps no state of its own (mapping state lives in `tracking`, Q-291).
   */
  scratch: Omit<EngineAdapters, 'queue' | 'configSnapshots'>;
  /** Channel types; only the inbound channel's settings are read, nothing connects. */
  channels: ChannelRegistry;
  /** Stage log lines; dropped when absent. */
  log?: LogSink;
}

export interface DryRunInput {
  tenantId: string;
  routeId: string;
  bytes: Uint8Array;
  /** The sample's name, as a received file's; it shows in a passthrough output's name. */
  filename?: string;
}

/** A parse or validation finding of the sample, as artifact error details carry it. */
export interface DryRunIssue {
  code: string;
  severity: 'error';
  message: string;
  recordId: string | null;
  path: string | null;
  field: string | null;
  /** Segment number, from the start of the document or file. */
  segment: number | null;
  byteOffset: number | null;
}

/** One outbound file the route would send. */
export interface DryRunOutput {
  editype: Editype;
  messageType: string | null;
  toPartnerId: string | null;
  channelId: string | null;
  /** The name the deliver stage would give it, or null when the name cannot be made. */
  filename: string | null;
  /** The file's text, cut to `DRY_RUN_PREVIEW_BYTES`; null for a binary file. */
  preview: string | null;
}

export interface DryRunResult {
  /** No artifact of the run ended in `error`. */
  ok: boolean;
  /** Documents the sample was split into. */
  documents: number;
  outputs: DryRunOutput[];
  issues: DryRunIssue[];
  /** The first error of the run: the file's, else the first document's. */
  error: ArtifactError | null;
  /**
   * Always `placeholder` (Q-291): counters and mapping state start empty in the scratch stores, so
   * control numbers in previews are the first of each counter, and no real counter moves.
   */
  controlNumbers: 'placeholder';
}

const silent: LogSink = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * Runs receive, parse, translate and envelope (section 8 stages 1 to 4) for a sample against the
 * tenant's current config snapshot, with the route's own inbound leg, and reports what would be
 * sent (WP-504 AC10). The real stages run over the scratch stores; nothing is delivered, and a leg
 * that merges is shown as one unmerged output per document. A route that is not in the snapshot
 * throws NOT_FOUND with `details.field = 'routeId'`.
 */
export async function dryRunRoute(deps: DryRunDeps, input: DryRunInput): Promise<DryRunResult> {
  const { tenantId, routeId } = input;
  const config = await deps.snapshots.current(tenantId);
  const route = config.routes.find((r) => r.id === routeId);
  if (route === undefined) {
    throw new SpurError('NOT_FOUND', 'No active route has this id in the current configuration', {
      details: { field: 'routeId', routeId },
    });
  }
  const [leg] = [...route.inbound].sort((a, b) => a.seq - b.seq);
  const ran = await runSample(deps, config, route, leg?.channelId, input);
  if (ran instanceof SpurError) return failed(ran);
  return report(ran.adapters, config, tenantId, ran.fileId);
}

/** A sample's run over the scratch stores: the adapters it wrote to and its received file. */
interface SampleRun {
  adapters: EngineAdapters;
  fileId: string;
}

/**
 * Receives the sample on the route's inbound channel and runs every process job the stages queue
 * until none is left (section 8 stages 1 to 4). A SpurError is the file's own failure, before
 * any artifact settled. `signal` stops the run between jobs (REQ-API-015 time limit).
 */
async function runSample(
  deps: DryRunDeps,
  config: CompiledConfig,
  route: CompiledRoute,
  channelId: string | undefined,
  input: { tenantId: string; bytes: Uint8Array; filename?: string; signal?: AbortSignal },
): Promise<SampleRun | SpurError> {
  const { tenantId, bytes } = input;
  const routeId = route.id;
  const channel = config.channels.find((c) => c.id === channelId && c.direction === 'in');
  if (channel === undefined) {
    return new SpurError('CONFIG_INVALID', 'The route has no active inbound channel', {
      details: { routeId },
    });
  }

  // Only this route serves the channel, and no leg merges: each document is one output.
  const dryConfig: CompiledConfig = {
    ...config,
    routes: [
      {
        ...route,
        outbound: route.outbound.map((l) => ({ ...l, mergePolicy: { kind: 'none' } })),
      },
    ],
    channels: config.channels.map((c) => (c.id === channel.id ? { ...c, archive: false } : c)),
  };
  const queued: { job: DocumentJob; receiveCount: number }[] = [];
  const queue: JobQueue = {
    async send(name, jobs) {
      // Flush and deliver jobs are dropped: nothing is merged or sent.
      if (name === 'process')
        queued.push(...jobs.map((job) => ({ job: asDocumentJob(job), receiveCount: 1 })));
    },
  };
  const adapters: EngineAdapters = {
    ...deps.scratch,
    queue,
    configSnapshots: {
      current: async () => dryConfig,
      publish: async () => {
        throw new SpurError('INTERNAL', 'A dry run publishes no config snapshot');
      },
    },
  };
  const engine: EngineDeps = {
    adapters,
    channels: deps.channels,
    log: deps.log ?? silent,
    // Metrics of a dry run would count as real traffic.
    metrics: () => {},
  };

  // Fixed ids: the scratch stores are new on every call, and the result does not change between
  // two runs of one sample (WP-504c AC6).
  const runId = childId(routeId, 'received', 0);
  const { tracking, clock } = adapters;
  await tracking.createRun(tenantId, {
    id: runId,
    trigger: 'manual',
    startedAt: clock.now().toISOString(),
    routeId,
  });
  let fileId: string;
  try {
    const sink = createReceiveSink(engine);
    const name = input.filename ?? 'sample';
    // WP-539 AC9: the sink takes the channel as given, so its archive is turned off here too.
    ({ artifactId: fileId } = await sink.receive(
      tenantId,
      { ...channel, archive: false },
      {
        remoteId: 'dry-run',
        name,
        size: bytes.byteLength,
        open: async () => Readable.from([Buffer.from(bytes)]),
      },
      { runId },
    ));
  } catch (error) {
    if (!isSpurError(error)) throw error;
    return error;
  }

  const handle = createQueueHandler(
    'process',
    STAGE_DEFINITIONS.filter((d) => d.queue === 'process'),
    engine,
  );
  for (let n = 0; queued.length > 0; n++) {
    if (input.signal?.aborted) return budgetSpent();
    if (n >= DRY_RUN_MAX_JOBS) {
      return new SpurError('INTERNAL', 'The dry run did not finish');
    }
    const next = queued.shift() as (typeof queued)[number];
    const failedIds = await handle([{ messageId: String(n), ...next }]);
    // A redelivery, as the transport would make; the last attempt settles the artifact.
    if (failedIds.length > 0 && next.receiveCount <= ATTEMPT_LIMIT) {
      queued.push({ job: next.job, receiveCount: next.receiveCount + 1 });
    }
  }
  return { adapters, fileId };
}

/** SPEC-Q-1071: the synchronous call's time limit passed; reported as the mapping timeout. */
export const budgetSpent = (): SpurError =>
  new SpurError('MAPPING_TIMEOUT', 'The call ran past its time limit');

function failed(error: SpurError): DryRunResult {
  return {
    ok: false,
    documents: 0,
    outputs: [],
    issues: [],
    error: toArtifactError(error),
    controlNumbers: 'placeholder',
  };
}

/** Every artifact under the received file, each once, parents before children. */
async function lineage(
  { tracking }: EngineAdapters,
  tenantId: string,
  fileId: string,
): Promise<Artifact[]> {
  const seen = new Set<string>([fileId]);
  const out: Artifact[] = [];
  const pending = [fileId];
  while (pending.length > 0) {
    const id = pending.shift() as string;
    const artifact = await tracking.getArtifact(tenantId, id);
    if (artifact === null) continue;
    out.push(artifact);
    let cursor: string | undefined;
    do {
      const page = await tracking.listChildren(
        tenantId,
        id,
        cursor === undefined ? {} : { cursor },
      );
      for (const { childId: child } of page.items) {
        if (!seen.has(child)) {
          seen.add(child);
          pending.push(child);
        }
      }
      cursor = page.cursor;
    } while (cursor !== undefined);
  }
  return out;
}

async function report(
  adapters: EngineAdapters,
  config: CompiledConfig,
  tenantId: string,
  fileId: string,
): Promise<DryRunResult> {
  const artifacts = await lineage(adapters, tenantId, fileId);
  const failures = artifacts.filter((a) => a.status === 'error');
  const issues: DryRunIssue[] = [];
  for (const { error } of failures) issues.push(...(await issuesOf(adapters, error)));
  const outputs: DryRunOutput[] = [];
  for (const a of artifacts) {
    if (a.kind === 'file' && a.direction === 'out')
      outputs.push(await outputOf(adapters, config, a));
  }
  return {
    ok: failures.length === 0,
    documents: artifacts.filter((a) => a.kind === 'document' && a.direction === 'in').length,
    outputs,
    issues,
    error: failures[0]?.error ?? null,
    controlNumbers: 'placeholder',
  };
}

/** The issues of an error's details; a long list was stored in a chunk object (`withDetailsRef`). */
async function issuesOf(
  { blobs }: EngineAdapters,
  error: ArtifactError | undefined,
): Promise<DryRunIssue[]> {
  const details = error?.details as { issues?: IssueDetail[]; ref?: ArtifactBlobRef } | undefined;
  let found = details?.issues ?? [];
  if (details?.ref !== undefined) {
    const stored = (await readCdxRecord(blobs, details.ref)) as { issues?: IssueDetail[] };
    found = stored.issues ?? found;
  }
  return found.map((i) => ({
    code: i.code,
    severity: 'error',
    message: i.message,
    recordId: i.recordId ?? null,
    path: i.path ?? null,
    field: i.field ?? null,
    segment: i.segment ?? null,
    byteOffset: i.offset ?? null,
  }));
}

async function outputOf(
  adapters: EngineAdapters,
  config: CompiledConfig,
  file: Artifact,
): Promise<DryRunOutput> {
  const bytes = await bytesOf(adapters, file);
  return {
    editype: file.editype ?? sniffEditype(bytes) ?? 'fixed',
    messageType: file.messageType ?? null,
    toPartnerId: file.toPartnerId ?? null,
    channelId: file.channelId ?? null,
    filename: await filenameOf(adapters, config, file),
    preview: previewOf(bytes),
  };
}

async function bytesOf({ blobs }: EngineAdapters, file: Artifact): Promise<Uint8Array> {
  if (file.blob === undefined) return new Uint8Array();
  const { key, offset, length } = file.blob;
  const range = offset !== undefined && length !== undefined ? { offset, length } : undefined;
  return readAll(await blobs.get(key, range));
}

/**
 * The deliver stage's name (REQ-CH-001, Q-267), its filename hook included (WP-319): a template's
 * counters and the hook's state come from the scratch stores, so they are placeholders too (Q-291).
 * A name that cannot be made, by a failing template or hook, is null.
 */
async function filenameOf(
  adapters: EngineAdapters,
  config: CompiledConfig,
  file: Artifact,
): Promise<string | null> {
  const channel = config.channels.find((c) => c.id === file.channelId);
  try {
    if (channel === undefined) return checkFilename(file.filename ?? file.id);
    return await nameOf({ config, adapters, log: silent }, channel, file);
  } catch (error) {
    if (isSpurError(error)) return null;
    throw error;
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const lenient = new TextDecoder('utf-8');
const latin1 = new TextDecoder('latin1');

/**
 * The text of an output, cut to `DRY_RUN_PREVIEW_BYTES`. UTF-8, else ISO 8859-1 (the EDIFACT UNOC
 * set). Null for a binary file: one with a NUL byte, which no text format has.
 */
export function previewOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  const cut = bytes.byteLength > DRY_RUN_PREVIEW_BYTES;
  const head = cut ? bytes.subarray(0, DRY_RUN_PREVIEW_BYTES) : bytes;
  try {
    utf8.decode(bytes);
  } catch {
    return latin1.decode(head);
  }
  // A character split at the cut decodes to U+FFFD; it is dropped.
  return cut ? lenient.decode(head).replace(/\uFFFD+$/, '') : utf8.decode(head);
}

/** Q-963: the most output documents `POST /sync/{tenant}/translate` returns inline. */
export const SYNC_MAX_OUTPUTS = 10;
/**
 * The most output bytes one synchronous answer carries, all outputs together, so the answer
 * (base64 included) stays under the Lambda response limit of 6 MB (SPEC-Q-1071).
 */
export const SYNC_MAX_OUTPUT_BYTES = 3 * 1024 * 1024;

export interface SyncTranslateInput {
  tenantId: string;
  /** The route's code, as `?route=` names it (Q-963). */
  routeCode: string;
  /** An inbound channel's code; absent means the route's first inbound leg, as `dryRunRoute`. */
  channelCode?: string;
  bytes: Uint8Array;
  /** More outputs than this are counted, and none is read (`TOO_MANY_OUTPUTS`). */
  maxOutputs: number;
  /** Default `SYNC_MAX_OUTPUT_BYTES`. */
  maxOutputBytes?: number;
  /** Stops the run between jobs; the answer is then `budgetSpent`'s issue. */
  signal?: AbortSignal;
}

/** One output, whole: text as it is, bytes that are not UTF-8 text as base64. */
export interface SyncOutput {
  editype: Editype;
  messageType: string | null;
  contentType: string;
  encoding: 'utf8' | 'base64';
  body: string;
}

export interface SyncTranslateResult {
  ok: boolean;
  documents: number;
  issues: SampleIssue[];
  /** Empty when `outputCount` is over `maxOutputs` or the bodies over `maxOutputBytes`. */
  outputs: SyncOutput[];
  outputCount: number;
  /** All outputs' bytes together; 0 when they were not read. */
  outputBytes: number;
}

/**
 * `POST /sync/{tenant}/translate` (REQ-API-015, Q-963): the route's dry run (`dryRunRoute`) for a
 * body, by route and channel code, with the outputs whole instead of previews. Counters and state
 * start empty (Q-291), so control numbers are placeholders. A route or channel code the snapshot
 * does not hold throws NOT_FOUND with `details.field` `route` or `channel`.
 */
export async function syncTranslate(
  deps: DryRunDeps,
  input: SyncTranslateInput,
): Promise<SyncTranslateResult> {
  const { tenantId } = input;
  const config = await deps.snapshots.current(tenantId);
  const route = config.routes.find((r) => r.code === input.routeCode);
  if (route === undefined) {
    throw new SpurError('NOT_FOUND', 'No active route has this code', {
      details: { field: 'route' },
    });
  }
  let channelId: string | undefined;
  if (input.channelCode === undefined) {
    channelId = [...route.inbound].sort((a, b) => a.seq - b.seq)[0]?.channelId;
  } else {
    const legs = new Set(route.inbound.map((l) => l.channelId));
    channelId = config.channels.find(
      (c) => c.code === input.channelCode && c.direction === 'in' && legs.has(c.id),
    )?.id;
    if (channelId === undefined) {
      throw new SpurError('NOT_FOUND', 'The route has no inbound leg on a channel of this code', {
        details: { field: 'channel' },
      });
    }
  }
  const ran = await runSample(deps, config, route, channelId, input);
  const none = { outputs: [], outputCount: 0, outputBytes: 0 };
  if (ran instanceof SpurError) {
    return { ok: false, documents: 0, issues: [errorIssue(toArtifactError(ran))], ...none };
  }
  const { adapters, fileId } = ran;
  const artifacts = await lineage(adapters, tenantId, fileId);
  const issues: SampleIssue[] = [];
  for (const { status, error } of artifacts) {
    if (status !== 'error') continue;
    const found = await issuesOf(adapters, error);
    issues.push(...(found.length > 0 || error === undefined ? found : [errorIssue(error)]));
  }
  const files = artifacts.filter((a) => a.kind === 'file' && a.direction === 'out');
  const documents = artifacts.filter((a) => a.kind === 'document' && a.direction === 'in').length;
  const ok = artifacts.every((a) => a.status !== 'error');
  if (files.length > input.maxOutputs) {
    return { ok, documents, issues, ...none, outputCount: files.length };
  }
  const maxBytes = input.maxOutputBytes ?? SYNC_MAX_OUTPUT_BYTES;
  const outputs: SyncOutput[] = [];
  let outputBytes = 0;
  for (const file of files) {
    const bytes = await bytesOf(adapters, file);
    outputBytes += bytes.byteLength;
    if (outputBytes > maxBytes) {
      return { ok, documents, issues, ...none, outputCount: files.length, outputBytes };
    }
    const editype = file.editype ?? sniffEditype(bytes) ?? 'fixed';
    outputs.push({
      editype,
      messageType: file.messageType ?? null,
      contentType: contentTypeOf(editype),
      ...bodyOf(editype, bytes),
    });
  }
  return { ok, documents, issues, outputs, outputCount: files.length, outputBytes };
}

/** An artifact error without detailed issues, as one issue of the answer. */
const errorIssue = (error: ArtifactError): SampleIssue => sampleIssue(error.code, error.message);

/** Editypes whose files are bytes, never text. */
const BINARY_EDITYPES: ReadonlySet<Editype> = new Set(['xlsx', 'raw']);

/** The output as UTF-8 text when it is, else base64 (Q-963), so no byte is changed. */
function bodyOf(editype: Editype, bytes: Uint8Array): Pick<SyncOutput, 'encoding' | 'body'> {
  if (!BINARY_EDITYPES.has(editype) && !bytes.includes(0)) {
    try {
      return { encoding: 'utf8', body: utf8.decode(bytes) };
    } catch {
      // Not UTF-8 (an ISO 8859-1 EDIFACT file, say): base64 keeps its bytes.
    }
  }
  return { encoding: 'base64', body: Buffer.from(bytes).toString('base64') };
}
