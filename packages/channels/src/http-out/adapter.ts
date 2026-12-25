import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { isSpurError, SPUR_ID_NAMESPACE, SpurError } from '@spur/domain';
import type { Clock, CompiledChannel, ConfigSnapshots } from '@spur/ports';
import { Agent, type Dispatcher, request } from 'undici';
import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';
import {
  assertDestinationPolicy,
  type CheckedConnectorOptions,
  createCheckedConnector,
  type DestinationPolicy,
  DestinationRefused,
  type DestinationResolver,
  logDestinationRefused,
  type RefusalScope,
} from '../destination/index.ts';
import { ChannelFailure, toChannelError } from '../errors.ts';
import type { ReceiveSink } from '../sink.ts';
import { openSource, sendTimeout, throwIfStopped } from '../stop.ts';
import type {
  ChannelCtx,
  ChannelTestCtx,
  ChannelTestResult,
  OutboundChannelAdapter,
  OutgoingFile,
  Secrets,
  SendReceipt,
} from '../types.ts';
import { drain, readCapped } from './body.ts';
import {
  HTTP_OUT_TYPE,
  type HttpOutAuth,
  type HttpOutSettings,
  httpOutDestinationIssues,
  httpOutSecretFields,
  httpOutSettingsSchemaFor,
  isSuccess,
  REQUIRED_SECRETS,
} from './settings.ts';
import { TokenCache } from './token-cache.ts';

/** A cached token is renewed this long before it expires. */
export const TOKEN_EXPIRY_MARGIN_SECONDS = 60;
/** Largest response body read for `storeResponse`; the 50 MB file cap of section 4. */
export const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;
/** Largest token endpoint answer read; anything larger is not a token (R-12). */
export const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

export interface HttpOutDeps {
  /** Time for the token cache (REQ-CON-006). */
  clock: Clock;
  /** Needed only for `storeResponse`. */
  sink?: ReceiveSink;
  /** Needed only for `storeResponse`: finds the inbound channel by `responseChannelId`. */
  config?: Pick<ConfigSnapshots, 'current'>;
  /**
   * Where the adapter may connect (REQ-SEC-012, CR-038). Required, so an adapter cannot be
   * built without a decision; local runtimes pass `{ enforce: false, allowedNetworks: [] }`.
   */
  destinations: DestinationPolicy;
  /** Name resolution for the destination check; default the system resolver. Tests fake it. */
  resolve?: DestinationResolver;
  /**
   * Socket options for the adapter's own undici connector, such as a test CA. The adapter
   * always builds its Agent itself, with a connector that applies `destinations` to every
   * connection at connect time, so no caller can hand it a dispatcher that skips the check.
   */
  connect?: CheckedConnectorOptions;
  /** Waits between retries; tests pass a fake. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.coerce.number().nonnegative().optional(),
});

/**
 * Node and undici error codes that prove the request never reached the remote, so another
 * attempt within one send cannot deliver the file twice (R-12, REQ-ENG-006). A reset, broken
 * pipe or closed socket can come after the remote read the request: it ends the send, and the
 * deliver job's backoff decides (REQ-ENG-050..055).
 */
const RETRYABLE_CODES = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const TIMEOUT_CODES = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

/** Classifies an undici failure, keeping only its kind (never its message). */
function transportError(error: unknown): unknown {
  const code = codeOf(error);
  if (code !== undefined && TIMEOUT_CODES.has(code)) return new ChannelFailure('timeout');
  if (code === 'UND_ERR_SOCKET' || code === 'UND_ERR_CLOSED') return new ChannelFailure('reset');
  return error;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/** A safe summary of a refusal: status, content type and size, never body content. */
function refusal(status: number, headers: Record<string, unknown>, bytes: number): SpurError {
  const contentType = String(headers['content-type'] ?? '').slice(0, 100);
  return new SpurError('CHANNEL_REJECTED', 'The remote refused the file', {
    details: { status, contentType, responseBytes: bytes },
  });
}

function requireSecrets(auth: HttpOutAuth, secrets: Secrets): void {
  const missing = REQUIRED_SECRETS[auth.kind].filter((f) => !secrets[f]);
  if (missing.length > 0) {
    throw new SpurError('CONFIG_INVALID', 'Channel secret is missing fields for its auth kind', {
      details: { auth: auth.kind, missing },
    });
  }
}

/** The response artifact id, derived from the outbound artifact (REQ-CON-007). */
export const responseArtifactId = (artifactId: string): string =>
  uuidv5(`${HTTP_OUT_TYPE}|response|${artifactId.toLowerCase()}`, SPUR_ID_NAMESPACE);

/**
 * `http-out` (REQ-CH-009): POST or PUT of a file to a partner URL with undici. Basic, bearer or
 * OAuth2 client-credentials auth; configurable success codes, timeout and retries; optional
 * storage of the response body as an inbound artifact through the ReceiveSink.
 */
export function createHttpOutAdapter(deps: HttpOutDeps): OutboundChannelAdapter<HttpOutSettings> {
  const policy = deps.destinations;
  // A malformed policy fails here, when the adapter is built, never at connect.
  assertDestinationPolicy(policy);
  const sleep = deps.sleep ?? defaultSleep;
  const lookupOptions = deps.resolve === undefined ? {} : { resolve: deps.resolve };
  // The only dispatcher: every connection (delivery, token, probe) is checked at connect time.
  const dispatcher = new Agent({
    connect: createCheckedConnector(policy, { ...lookupOptions, connect: deps.connect ?? {} }),
  });

  /** Every request of the adapter (delivery, token, probe) goes through the policy. */
  async function call(
    url: string,
    options: Omit<Dispatcher.RequestOptions, 'origin' | 'path'>,
  ): Promise<Dispatcher.ResponseData> {
    // Redirects are never followed (REQ-CH-009 as amended): undici's request does not follow
    // them without a redirect interceptor, and a 3xx is judged by successCodes.
    return request(url, { ...options, dispatcher });
  }

  /**
   * Settings saved before the policy changed are refused before any connection
   * (REQ-CH-009 as amended, REQ-SEC-004). Only the scheme rule gives CONFIG_INVALID here; a
   * refused literal address is left to the connect-time check, so it gets the same code and
   * message as every other refused address (REQ-CH-005 as amended). // SPEC-Q-465
   */
  function assertSettingsAllowed(settings: HttpOutSettings): void {
    const issues = httpOutDestinationIssues(policy, settings).filter((i) => i.kind === 'scheme');
    if (issues.length > 0) {
      throw new SpurError('CONFIG_INVALID', 'Channel settings need https under this runtime', {
        details: { fields: issues.map((i) => i.path.join('.')) },
      });
    }
  }
  /** Token cache by endpoint, client and scopes; values never leave this closure. */
  const tokens = new TokenCache(deps.clock);

  const cacheKey = (auth: Extract<HttpOutAuth, { kind: 'oauth2ClientCredentials' }>, s: Secrets) =>
    createHash('sha256')
      .update([auth.authUrl, s.clientId, s.clientSecret, auth.scopes.join(' ')].join('\n'))
      .digest('hex');

  /**
   * Requests a token. `scope` names the channel for the log lines of a refused request
   * (WP-414, PR #275 follow-up): `channel.destination-refused` with operation `token` when the
   * policy refuses the endpoint, `http-out.token-refused` with the status when the endpoint
   * answers with an error. Never the URL, client id, secret or body.
   */
  async function fetchToken(
    auth: Extract<HttpOutAuth, { kind: 'oauth2ClientCredentials' }>,
    secrets: Secrets,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    scope: RefusalScope | undefined,
  ): Promise<string> {
    // RFC 6749 section 4.4 with client_secret_basic (section 2.3.1): form-encoded id and secret.
    const basic = Buffer.from(
      `${encodeURIComponent(secrets.clientId ?? '')}:${encodeURIComponent(secrets.clientSecret ?? '')}`,
    ).toString('base64');
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    if (auth.scopes.length > 0) form.set('scope', auth.scopes.join(' '));
    let response: Dispatcher.ResponseData;
    try {
      response = await call(auth.authUrl, {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      const mapped = toChannelError(transportError(error));
      logDestinationRefused(scope, 'token', mapped);
      throw mapped;
    }
    const { statusCode } = response;
    if (statusCode < 200 || statusCode > 299) {
      scope?.logger.warn('http-out.token-refused', {
        ...(scope.channelId === undefined ? {} : { channelId: scope.channelId }),
        status: statusCode,
      });
    }
    if (statusCode >= 500 || statusCode === 429) {
      await drain(response.body);
      throw new ChannelFailure('connect');
    }
    if (statusCode < 200 || statusCode > 299) {
      await drain(response.body);
      throw new SpurError('CHANNEL_AUTH', 'The token endpoint refused the client credentials', {
        details: { status: statusCode },
      });
    }
    let raw: Buffer;
    try {
      raw = await readCapped(response.body, MAX_TOKEN_RESPONSE_BYTES);
    } catch (error) {
      if (isSpurError(error) && error.code === 'FILE_TOO_LARGE') {
        // Not parsed: an answer this large is not a token (R-12).
        throw new SpurError('CHANNEL_REJECTED', 'The token endpoint answer is too large', {
          details: { maxBytes: MAX_TOKEN_RESPONSE_BYTES },
        });
      }
      throw toChannelError(transportError(error));
    }
    let parsed: z.infer<typeof tokenResponseSchema>;
    try {
      parsed = tokenResponseSchema.parse(JSON.parse(raw.toString('utf8')));
    } catch {
      throw new SpurError('CHANNEL_AUTH', 'The token endpoint returned no usable access token');
    }
    const now = deps.clock.now().getTime();
    const lifetime = (parsed.expires_in ?? 0) - TOKEN_EXPIRY_MARGIN_SECONDS;
    if (lifetime > 0) {
      tokens.set(cacheKey(auth, secrets), {
        token: parsed.access_token,
        expiresAt: now + lifetime * 1000,
      });
    }
    return parsed.access_token;
  }

  /** The Authorization header; `cached` reports whether an OAuth2 token came from the cache. */
  async function authorization(
    settings: HttpOutSettings,
    secrets: Secrets,
    signal: AbortSignal | undefined,
    scope: RefusalScope | undefined,
  ): Promise<{ header?: string; cached: boolean }> {
    const auth = settings.auth;
    switch (auth.kind) {
      case 'none':
        return { cached: false };
      case 'basic':
        return {
          header: `Basic ${Buffer.from(`${secrets.username}:${secrets.password}`).toString('base64')}`,
          cached: false,
        };
      case 'bearer':
        return { header: `Bearer ${secrets.token}`, cached: false };
      case 'oauth2ClientCredentials': {
        const hit = tokens.get(cacheKey(auth, secrets));
        if (hit !== undefined) return { header: `Bearer ${hit}`, cached: true };
        const token = await fetchToken(
          auth,
          secrets,
          settings.timeoutSeconds * 1000,
          signal,
          scope,
        );
        return { header: `Bearer ${token}`, cached: false };
      }
    }
  }

  const forget = (settings: HttpOutSettings, secrets: Secrets) => {
    if (settings.auth.kind === 'oauth2ClientCredentials') {
      tokens.delete(cacheKey(settings.auth, secrets));
    }
  };

  async function inboundChannel(tenantId: string, id: string): Promise<CompiledChannel> {
    if (deps.sink === undefined || deps.config === undefined) {
      throw new SpurError('CONFIG_INVALID', 'storeResponse needs a receive sink and config');
    }
    const channel = (await deps.config.current(tenantId)).channels.find((c) => c.id === id);
    if (channel === undefined || channel.direction !== 'in') {
      throw new SpurError('CONFIG_INVALID', 'responseChannelId is not an inbound channel', {
        details: { responseChannelId: id },
      });
    }
    return channel;
  }

  async function store(
    ctx: ChannelCtx,
    file: OutgoingFile,
    settings: HttpOutSettings,
    body: Buffer,
  ): Promise<string> {
    const channel = await inboundChannel(ctx.tenantId, settings.responseChannelId as string);
    const artifactId = responseArtifactId(file.artifactId);
    try {
      const result = await (deps.sink as ReceiveSink).receive(
        ctx.tenantId,
        channel,
        {
          remoteId: artifactId,
          name: `${file.filename}.response`,
          size: body.length,
          open: async () => Readable.from([body]),
        },
        { runId: ctx.runId, artifactId, signal: ctx.signal },
      );
      return result.artifactId;
    } catch (error) {
      // A repeat delivery (REQ-ENG-006): the first stored response is kept.
      if (isSpurError(error) && error.code === 'CONFLICT') return artifactId;
      throw error;
    }
  }

  async function attempts(
    ctx: ChannelCtx,
    file: OutgoingFile,
    settings: HttpOutSettings,
    secrets: Secrets,
  ): Promise<SendReceipt> {
    assertSettingsAllowed(settings);
    requireSecrets(settings.auth, secrets);
    const startedAt = ctx.clock.now();
    const timeoutMs = settings.timeoutSeconds * 1000;
    let refetched = false;
    let attempt = 0;
    const scope: RefusalScope = {
      channelId: ctx.channel.id,
      channelType: ctx.channel.type,
      logger: ctx.logger,
    };
    for (;;) {
      attempt += 1;
      const auth = await authorization(settings, secrets, ctx.signal, scope);
      let response: Dispatcher.ResponseData;
      try {
        response = await call(settings.url, {
          method: settings.method,
          headers: {
            ...settings.headers,
            'content-type': settings.contentType,
            'content-length': String(file.size),
            'content-disposition': `attachment; filename="${file.filename.replace(/["\\\r\n]/g, '_')}"`,
            ...(auth.header === undefined ? {} : { authorization: auth.header }),
          },
          body: await openSource(ctx.signal, file),
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
          signal: ctx.signal,
        });
      } catch (error) {
        if (error instanceof DestinationRefused) {
          // The reason code only: never the host, address or URL (REQ-CON-004, REQ-CON-008).
          ctx.logger.warn('http-out.destination-refused', {
            channelId: ctx.channel.id,
            artifactId: file.artifactId,
            reason: error.reason,
          });
          const mapped = toChannelError(error);
          logDestinationRefused(scope, 'send', mapped);
          throw mapped;
        }
        const code = codeOf(error);
        const retry =
          code !== undefined && RETRYABLE_CODES.has(code) && attempt <= settings.maxRetries;
        ctx.logger.warn('http-out.attempt-failed', {
          channelId: ctx.channel.id,
          artifactId: file.artifactId,
          attempt,
          errorCode: code ?? 'unknown',
          retry,
        });
        if (retry) {
          await sleep(settings.retryDelaySeconds * 1000, ctx.signal);
          continue;
        }
        throw toChannelError(transportError(error));
      }

      const status = response.statusCode;
      const logData = { channelId: ctx.channel.id, artifactId: file.artifactId, attempt, status };
      if (isSuccess(settings, status)) {
        let body: Buffer | undefined;
        if (settings.storeResponse) body = await readCapped(response.body, MAX_RESPONSE_BYTES);
        else {
          // The remote has accepted the file; an abort now does not undo that.
          await drain(response.body).catch((error: unknown) => {
            if (!ctx.signal.aborted) throw error;
          });
        }
        const receipt: SendReceipt = {
          remoteName: file.filename,
          bytes: file.size,
          startedAt,
          completedAt: ctx.clock.now(),
        };
        if (body !== undefined) receipt.responseArtifactId = await store(ctx, file, settings, body);
        ctx.logger.info('http-out.sent', logData);
        return receipt;
      }
      const bytes = await drain(response.body);
      ctx.logger.warn('http-out.refused', logData);
      if (status === 401 && auth.cached && !refetched) {
        refetched = true;
        forget(settings, secrets);
        continue;
      }
      if (status === 401 || status === 403) {
        forget(settings, secrets);
        throw new SpurError('CHANNEL_AUTH', 'The remote refused the credentials', {
          details: { status },
        });
      }
      if (status === 429 || status >= 500) {
        if (attempt <= settings.maxRetries) {
          await sleep(settings.retryDelaySeconds * 1000, ctx.signal);
          continue;
        }
        throw new SpurError('CHANNEL_UNREACHABLE', 'The remote kept failing; retries exhausted', {
          details: { status, attempts: attempt },
        });
      }
      throw refusal(status, response.headers, bytes);
    }
  }

  /** Every failure after the abort is the send timeout, whatever undici makes of it. */
  async function send(
    ctx: ChannelCtx,
    file: OutgoingFile,
    settings: HttpOutSettings,
    secrets: Secrets,
  ): Promise<SendReceipt> {
    throwIfStopped(ctx.signal);
    try {
      return await attempts(ctx, file, settings, secrets);
    } catch (error) {
      throw ctx.signal.aborted ? sendTimeout() : error;
    }
  }

  async function test(
    settings: HttpOutSettings,
    secrets: Secrets,
    ctx?: ChannelTestCtx,
  ): Promise<ChannelTestResult> {
    assertSettingsAllowed(settings);
    requireSecrets(settings.auth, secrets);
    const timeoutMs = settings.timeoutSeconds * 1000;
    if (settings.testProbe === 'token' && settings.auth.kind === 'oauth2ClientCredentials') {
      await fetchToken(settings.auth, secrets, timeoutMs, undefined, ctx);
    } else {
      const auth = await authorization(settings, secrets, undefined, ctx);
      let response: Dispatcher.ResponseData;
      try {
        response = await call(settings.url, {
          method: settings.testProbe === 'OPTIONS' ? 'OPTIONS' : 'HEAD',
          headers: {
            ...settings.headers,
            ...(auth.header === undefined ? {} : { authorization: auth.header }),
          },
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
        });
      } catch (error) {
        throw toChannelError(transportError(error));
      }
      await drain(response.body);
      const status = response.statusCode;
      if (status === 401 || status === 403) {
        forget(settings, secrets);
        throw new SpurError('CHANNEL_AUTH', 'The remote refused the credentials', {
          details: { status },
        });
      }
      // Any other answer below 500 proves the endpoint is reachable (a HEAD may be 405).
      if (status >= 500) {
        throw new SpurError('CHANNEL_UNREACHABLE', 'The remote answered the probe with an error', {
          details: { status },
        });
      }
    }
    return { ok: true, latencyMs: null, errorCode: null, message: null };
  }

  return {
    type: HTTP_OUT_TYPE,
    settings: httpOutSettingsSchemaFor(policy),
    secretFields: httpOutSecretFields,
    supportsRename: false,
    send,
    test,
  };
}
