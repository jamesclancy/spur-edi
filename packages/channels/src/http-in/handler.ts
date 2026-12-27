import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  type ErrorCode,
  idSchema,
  isSpurError,
  newId,
  SPUR_ID_NAMESPACE,
  SpurError,
} from '@spur/domain';
import type {
  BlobStore,
  Clock,
  CompiledChannel,
  ConfigSnapshots,
  SecretStore,
  TrackingStore,
} from '@spur/ports';
import { v5 as uuidv5 } from 'uuid';
import { toChannelError } from '../errors.ts';
import { resolveSecrets } from '../secrets.ts';
import type { ReceiveSink } from '../sink.ts';
import type { ChannelLogger, IncomingFile } from '../types.ts';
import { API_KEY_HEADER, safeEqual, verifyHmac } from './auth.ts';
import {
  HTTP_IN_TYPE,
  type HttpInSettings,
  httpInSecretFields,
  httpInSettingsSchema,
} from './settings.ts';

export const IDEMPOTENCY_HEADER = 'idempotency-key';

export interface HttpInDeps {
  config: Pick<ConfigSnapshots, 'current'>;
  secrets: SecretStore;
  sink: ReceiveSink;
  /** Idempotency lookup (Q-052): the artifact item is the record of an earlier request. */
  tracking: Pick<TrackingStore, 'getArtifact'>;
  /** Reads an earlier request's stored body to compare its SHA-256. Never written here. */
  blobs: Pick<BlobStore, 'get'>;
  clock: Clock;
  logger?: ChannelLogger;
  /** Path prefix in front of `/inbound/{tenant}/{channel}`, for example `/api`. Default none. */
  basePath?: string;
  /**
   * The largest file the receive sink takes (NFR-06, `SPUR_MAX_FILE_BYTES`). A body over it, or
   * over the channel's `maxBodyBytes`, whichever is smaller, is 413 `FILE_TOO_LARGE` before the
   * sink sees it (WP-715). Default: the channel's limit alone.
   */
  maxFileBytes?: number;
}

/** What the edge knows about the caller beyond the request itself (WP-603 terminates mTLS). */
export interface HttpInEdgeContext {
  /** Verified client certificate identity, when the edge terminated mTLS. */
  clientIdentity?: string;
}

export type HttpInHandler = (request: Request, edge?: HttpInEdgeContext) => Promise<Response>;

/** UUIDv5 of channel id and Idempotency-Key (Q-052), so a repeat maps to the same artifact. */
export function idempotentArtifactId(channelId: string, key: string): string {
  return uuidv5(`${HTTP_IN_TYPE}|${channelId.toLowerCase()}|${key}`, SPUR_ID_NAMESPACE);
}

class Reply extends Error {
  readonly status: number;
  readonly code: ErrorCode;

  constructor(status: number, code: ErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const PATH = /^\/inbound\/([^/]+)\/([^/]+)\/?$/;
// Printable ASCII without spaces at the ends, as most HTTP clients generate (UUIDs, hashes).
const IDEMPOTENCY_KEY = /^[\x21-\x7e](?:[\x20-\x7e]{0,253}[\x21-\x7e])?$/;
const isSafeName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= 255 &&
  name !== '.' &&
  name !== '..' &&
  [...name].every((c) => c !== '/' && c !== '\\' && c.charCodeAt(0) > 0x1f && c !== '\x7f');

const notFound = (): Reply => new Reply(404, 'NOT_FOUND', 'No such inbound channel');
const unauthenticated = (): Reply =>
  new Reply(401, 'CHANNEL_AUTH', 'The request could not be authenticated');

/** File name from `?filename=` or `Content-Disposition`; unsafe or absent gives undefined. */
function fileName(url: URL, headers: Headers): string | undefined {
  let name = url.searchParams.get('filename') ?? undefined;
  if (name === undefined) {
    const disposition = headers.get('content-disposition') ?? '';
    const match = /filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(disposition);
    name = match?.[1] ?? match?.[2];
  }
  if (name === undefined || !isSafeName(name)) return;
  return name;
}

async function readBody(request: Request, max: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > max) {
    throw new Reply(413, 'FILE_TOO_LARGE', 'The body is larger than the channel allows');
  }
  if (request.body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Reply(413, 'FILE_TOO_LARGE', 'The body is larger than the channel allows');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function streamSha256(stream: Readable): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * The `http-in` handler for `POST /inbound/{tenant}/{channel}` (REQ-CH-008, REQ-API-010): a
 * Fetch API handler that WP-501 mounts on the API server and WP-602 wraps for Lambda. It
 * authenticates, stores the raw body through the ReceiveSink, and replies `202` with the
 * artifact id only after the sink resolves (NFR-08). The body is never logged.
 */
export function createHttpInHandler(deps: HttpInDeps): HttpInHandler {
  const log = deps.logger;
  const basePath = (deps.basePath ?? '').replace(/\/+$/, '');

  async function resolveChannel(url: URL): Promise<{ tenantId: string; channel: CompiledChannel }> {
    if (!url.pathname.startsWith(`${basePath}/`)) throw notFound();
    const match = PATH.exec(url.pathname.slice(basePath.length));
    // SPEC-Q-106: path segments are the tenant id and the channel id (UUIDs).
    const tenantId = (match?.[1] ?? '').toLowerCase();
    const channelId = (match?.[2] ?? '').toLowerCase();
    if (!idSchema.safeParse(tenantId).success || !idSchema.safeParse(channelId).success) {
      throw notFound();
    }
    let channels: CompiledChannel[];
    try {
      channels = (await deps.config.current(tenantId)).channels;
    } catch (error) {
      if (isSpurError(error) && error.code === 'NOT_FOUND') throw notFound();
      throw error;
    }
    // The snapshot holds active channels only (WP-012), so inactive ones are unknown here.
    const channel = channels.find((c) => c.id.toLowerCase() === channelId);
    if (channel === undefined || channel.direction !== 'in' || channel.type !== HTTP_IN_TYPE) {
      throw notFound();
    }
    return { tenantId, channel };
  }

  async function settingsOf(channel: CompiledChannel): Promise<HttpInSettings> {
    const parsed = httpInSettingsSchema.safeParse(channel.settings);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid http-in channel settings', {
        details: { channelId: channel.id, paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    return parsed.data;
  }

  /** The secret for the configured auth kind; a missing secret fails closed with 401. */
  async function secretOf(channel: CompiledChannel, settings: HttpInSettings): Promise<string> {
    const field = settings.auth === 'apiKey' ? 'apiKey' : 'hmacKey';
    try {
      const secrets = await resolveSecrets(channel, deps.secrets, {
        secretFields: httpInSecretFields,
      });
      const value = secrets[field];
      if (value !== undefined) return value;
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'CONFIG_INVALID') throw error;
    }
    log?.error('http-in.secret-missing', { channelId: channel.id, field });
    throw unauthenticated();
  }

  function checkContentType(settings: HttpInSettings, headers: Headers): void {
    const allowed = settings.allowedContentTypes;
    if (allowed === undefined || allowed.length === 0) return;
    const given = (headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!allowed.includes(given)) {
      throw new Reply(415, 'CHANNEL_REJECTED', 'The content type is not accepted by this channel');
    }
  }

  function checkMtls(settings: HttpInSettings, edge: HttpInEdgeContext | undefined): void {
    if (settings.mtls === undefined) return;
    const identity = edge?.clientIdentity;
    if (identity === undefined || !settings.mtls.allowedIdentities.includes(identity)) {
      throw unauthenticated();
    }
  }

  /** The earlier request's artifact id when its body matches; 409 when it does not. */
  async function earlier(tenantId: string, id: string, digest: string): Promise<string | null> {
    const existing = await deps.tracking.getArtifact(tenantId, id);
    if (existing === null) return null;
    const blob = existing.blob;
    const range =
      blob?.offset !== undefined && blob.length !== undefined
        ? { offset: blob.offset, length: blob.length }
        : undefined;
    const stored =
      blob === undefined ? '' : await streamSha256(await deps.blobs.get(blob.key, range));
    if (stored !== digest) {
      throw new Reply(409, 'CONFLICT', 'The Idempotency-Key was used with a different body');
    }
    return existing.id;
  }

  async function handle(request: Request, edge?: HttpInEdgeContext): Promise<Response> {
    const url = new URL(request.url);
    const { tenantId, channel } = await resolveChannel(url);
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    const settings = await settingsOf(channel);
    const secret = await secretOf(channel, settings);
    checkMtls(settings, edge);
    if (
      settings.auth === 'apiKey' &&
      !safeEqual(request.headers.get(API_KEY_HEADER) ?? '', secret)
    ) {
      throw unauthenticated();
    }
    checkContentType(settings, request.headers);
    const key = request.headers.get(IDEMPOTENCY_HEADER) ?? undefined;
    if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) {
      throw new Reply(400, 'CHANNEL_REJECTED', 'The Idempotency-Key header is malformed');
    }
    const body = await readBody(
      request,
      Math.min(settings.maxBodyBytes, deps.maxFileBytes ?? settings.maxBodyBytes),
    );
    if (settings.auth === 'hmac') {
      const check = verifyHmac(request.headers, body, secret, deps.clock.now().getTime());
      if (check !== 'ok') {
        log?.warn('http-in.auth-failed', { channelId: channel.id, reason: check });
        throw unauthenticated();
      }
    }

    const digest = sha256(body);
    const artifactId =
      key === undefined ? newId(deps.clock) : idempotentArtifactId(channel.id, key);
    if (key !== undefined) {
      const repeat = await earlier(tenantId, artifactId, digest);
      if (repeat !== null) {
        log?.info('http-in.repeat', { tenantId, channelId: channel.id, artifactId: repeat });
        return json(202, { artifactId: repeat });
      }
    }

    const file: IncomingFile = {
      remoteId: artifactId,
      name: fileName(url, request.headers) ?? artifactId,
      size: body.byteLength,
      open: async () => Readable.from([body]),
    };
    // SPEC-Q-106: one run per request until the engine (WP-309) says otherwise.
    const runId = newId(deps.clock);
    let stored: string;
    try {
      stored = (await deps.sink.receive(tenantId, channel, file, { runId, artifactId })).artifactId;
    } catch (error) {
      // Two requests with one key raced: the loser sees CONFLICT and replies as a repeat.
      if (key !== undefined && isSpurError(error) && error.code === 'CONFLICT') {
        const repeat = await earlier(tenantId, artifactId, digest);
        if (repeat !== null) return json(202, { artifactId: repeat });
      }
      const failure = toChannelError(error);
      log?.error('http-in.store-failed', { tenantId, channelId: channel.id, code: failure.code });
      return json(503, {
        error: { code: 'INTERNAL', message: 'The body could not be stored; retry later' },
      });
    }
    log?.info('http-in.received', {
      tenantId,
      channelId: channel.id,
      artifactId: stored,
      bytes: body.byteLength,
    });
    return json(202, { artifactId: stored });
  }

  return async (request, edge) => {
    try {
      return await handle(request, edge);
    } catch (error) {
      if (error instanceof Reply) {
        return json(error.status, { error: { code: error.code, message: error.message } });
      }
      const failure = toChannelError(error);
      log?.error('http-in.failed', { code: failure.code });
      return json(500, { error: { code: 'INTERNAL', message: 'The request failed' } });
    }
  };
}
