import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import {
  BEHAVIOUR_API,
  BehaviourTable,
  CAPTURE_MAX_BODY_BYTES,
  CAPTURE_PREFIX,
  CAPTURES_API,
  CaptureStore,
  EVENT_WEBHOOK_PREFIX,
  MAX_BEHAVIOUR_DELAY_MS,
} from './capture.ts';
import { PERSONA_NAMES, type PersonaConfig } from './config.ts';
import { type SimContext, systemClock } from './context.ts';
import type { RunReport } from './report.ts';
import { runPersonas } from './runner.ts';
import type { WebhookInbox } from './webhook.ts';

/** Largest webhook or control request body the service reads. */
export const MAX_BODY_BYTES = 1024 * 1024;

export const runRequestSchema = z.strictObject({
  personas: z.array(z.enum(PERSONA_NAMES)).min(1).max(4).optional(),
  seed: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .optional(),
});
export type RunRequest = z.infer<typeof runRequestSchema>;

export interface ServiceOptions {
  host: string;
  port: number;
  /** The persona definitions, loaded once at start. */
  personas: readonly PersonaConfig[];
  webhooks: WebhookInbox;
  /** The HTTP capture area's store (WP-408b); default a store with the default bounds. */
  captures?: CaptureStore;
  /** How the capture area answers, by path prefix or exact path; default an empty table. */
  behaviours?: BehaviourTable;
  /** A context for one run with this seed. */
  context(seed: string): SimContext;
  /** Seed for a run that names none; default the current time, so control numbers change. */
  defaultSeed?: () => string;
  now?: () => number;
}

export interface SimulatorService {
  url: string;
  port: number;
  close(): Promise<void>;
}

class BodyTooLarge extends Error {}

/**
 * Reads a request body of at most `limit` bytes. A larger body is read to its end without being
 * kept, so the client gets its `413` instead of a reset connection.
 */
async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= limit) chunks.push(chunk as Buffer);
    else chunks.length = 0;
  }
  if (size > limit) throw new BodyTooLarge();
  return Buffer.concat(chunks, size);
}

/**
 * `GET` and `DELETE /_captures` query: `prefix` (default `/capture/`) or the exact `path`
 * (WP-408d), never both.
 */
const captureQuerySchema = z
  .strictObject({
    prefix: z.string().startsWith('/').max(4096).optional(),
    path: z.string().startsWith('/').max(4096).optional(),
    since: z.coerce.number().int().min(0).default(0),
  })
  .refine((q) => q.prefix === undefined || q.path === undefined)
  .transform(({ prefix, path, since }) => ({
    match: path === undefined ? (prefix ?? CAPTURE_PREFIX) : { path },
    since,
  }));

/**
 * `PUT` and `DELETE /_captures/behaviour` query: `prefix` (default `/capture/`) or the one exact
 * `path` (WP-717, as the read-back takes), never both.
 */
const behaviourQuerySchema = z
  .strictObject({
    prefix: z.string().startsWith(CAPTURE_PREFIX).max(4096).optional(),
    path: z.string().startsWith(CAPTURE_PREFIX).max(4096).optional(),
  })
  .refine((q) => q.prefix === undefined || q.path === undefined)
  .transform(({ prefix, path }) => ({
    match: path === undefined ? (prefix ?? CAPTURE_PREFIX) : { path },
  }));

/**
 * `PUT /_captures/behaviour` body (WP-408c); every field has the normal answer's default.
 * `status` is a final answer, so `1xx` is refused with `400` until Q-405 is answered.
 */
export const behaviourSchema = z.strictObject({
  status: z.number().int().min(200).max(599).default(200), // SPEC-Q-405
  times: z.number().int().positive().nullable().default(null),
  delayMs: z.number().int().min(0).max(MAX_BEHAVIOUR_DELAY_MS).default(0),
  drop: z.boolean().default(false),
});

/** Header names (already lower-cased by node) to one value each; repeats joined with `, `. */
const headerMap = (req: IncomingMessage): Record<string, string> =>
  Object.fromEntries(
    Object.entries(req.headersDistinct).map(([name, values]) => [name, (values ?? []).join(', ')]),
  );

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

/**
 * The long-running `spur-sim serve` (Q-013): `GET /health` for the compose health check, the
 * personas' webhook paths (FlatFile Inc's `http-out` target), and `POST /runs` to run personas
 * once and return the report. One run at a time. Any `POST` or `PUT` under `/capture/` is
 * recorded in memory and read back under `/_captures` (WP-408b, an `http-out` twin for any
 * partner URL); `/_captures/behaviour` sets how it answers under a prefix (WP-408c) or on one
 * exact path (WP-717). Any `POST` under `/event-webhooks/` is recorded the same way, for signed
 * event webhooks (WP-837). Nothing here logs bodies or header values.
 */
export async function startSimulatorService(options: ServiceOptions): Promise<SimulatorService> {
  const now = options.now ?? systemClock.now;
  const webhookPaths = new Set(
    options.personas.flatMap((p) => (p.persona === 'flatfile' ? [p.channel.webhookPath] : [])),
  );
  const captures = options.captures ?? new CaptureStore();
  const captureLimit = Math.min(CAPTURE_MAX_BODY_BYTES, captures.limits.maxBytes);
  const behaviours = options.behaviours ?? new BehaviourTable();
  /** Delays in progress, cleared on close so a long delay does not hold the process open. */
  const delays = new Set<{ timer: NodeJS.Timeout; resolve: () => void }>();
  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      const entry = {
        timer: setTimeout(() => {
          delays.delete(entry);
          resolve();
        }, ms),
        resolve,
      };
      delays.add(entry);
    });
  let running = false;

  async function run(body: Buffer): Promise<{ status: number; body: unknown }> {
    let json: unknown;
    try {
      json = body.length === 0 ? {} : JSON.parse(body.toString('utf8'));
    } catch {
      return { status: 400, body: { error: 'request body is not JSON' } };
    }
    const request = runRequestSchema.safeParse(json);
    if (!request.success) return { status: 400, body: { error: 'invalid run request' } };
    // No personas named: every persona the service has.
    const names = request.data.personas;
    const selected = names
      ? options.personas.filter((p) => names.includes(p.persona))
      : options.personas;
    if (names && selected.length !== names.length) {
      return { status: 400, body: { error: 'unknown persona' } };
    }
    if (running) return { status: 409, body: { error: 'a run is in progress' } };
    running = true;
    try {
      const seed = request.data.seed ?? (options.defaultSeed ?? (() => String(now())))();
      const report: RunReport = await runPersonas(selected, options.context(seed));
      return { status: 200, body: report };
    } finally {
      running = false;
    }
  }

  async function capture(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST' && req.method !== 'PUT') {
      res.setHeader('allow', 'POST, PUT');
      return send(res, 405, { error: 'method not allowed' });
    }
    const body = await readBody(req, captureLimit);
    // Counted only once the capture is stored, so a 413 does not use up a behaviour's `times`.
    const answer = behaviours.peek(url.pathname);
    const recorded = captures.add({
      method: req.method,
      path: url.pathname,
      query: url.search.slice(1),
      headers: headerMap(req),
      body,
      receivedAt: now(),
      answeredStatus: answer ? (answer.drop ? null : answer.status) : 200,
    });
    if (!recorded) return send(res, 413, { error: 'request failed' });
    behaviours.take(url.pathname);
    if (!answer) return send(res, 200, { received: true, id: recorded.id });
    if (answer.delayMs > 0) await delay(answer.delayMs);
    if (answer.drop) {
      req.socket.destroy();
      return;
    }
    return send(res, answer.status, {
      received: answer.status >= 200 && answer.status < 300,
      id: recorded.id,
    });
  }

  /**
   * The event webhook receiver (WP-837): records the request whole and answers `200`. A request
   * too large for the store answers `413`, which the sender retries as a failed delivery.
   */
  async function eventWebhook(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return send(res, 405, { error: 'method not allowed' });
    }
    const recorded = captures.add({
      method: 'POST',
      path: url.pathname,
      query: url.search.slice(1),
      headers: headerMap(req),
      body: await readBody(req),
      receivedAt: now(),
    });
    if (!recorded) return send(res, 413, { error: 'request failed' });
    return send(res, 200, { received: true });
  }

  /** The behaviours API: set, list and end how the capture area answers (prefix or path). */
  async function behaviour(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'PUT' && req.method !== 'DELETE') {
      res.setHeader('allow', 'GET, PUT, DELETE');
      return send(res, 405, { error: 'method not allowed' });
    }
    if (req.method === 'GET') return send(res, 200, { behaviours: behaviours.list() });
    const query = behaviourQuerySchema.safeParse(Object.fromEntries(url.searchParams));
    if (!query.success) return send(res, 400, { error: 'invalid behaviour query' });
    const { match } = query.data;
    if (req.method === 'DELETE') return send(res, 200, { deleted: behaviours.delete(match) });
    let json: unknown;
    try {
      json = JSON.parse((await readBody(req)).toString('utf8'));
    } catch (error) {
      if (error instanceof BodyTooLarge) throw error;
      return send(res, 400, { error: 'request body is not JSON' });
    }
    const parsed = behaviourSchema.safeParse(json);
    if (!parsed.success) return send(res, 400, { error: 'invalid behaviour' });
    if (!behaviours.set(match, parsed.data)) {
      return send(res, 409, { error: 'too many behaviours' });
    }
    const at = typeof match === 'string' ? { prefix: match } : { path: match.path };
    return send(res, 200, { ...at, ...parsed.data });
  }

  /** The read-back API: list, read one body, delete by prefix or exact path. */
  function readBack(req: IncomingMessage, res: ServerResponse, url: URL) {
    const rest = url.pathname.slice(CAPTURES_API.length);
    if (rest === '' || rest === '/') {
      if (req.method !== 'GET' && req.method !== 'DELETE') {
        return send(res, 405, { error: 'method not allowed' });
      }
      const query = captureQuerySchema.safeParse(Object.fromEntries(url.searchParams));
      if (!query.success) return send(res, 400, { error: 'invalid capture query' });
      if (req.method === 'DELETE') {
        return send(res, 200, { deleted: captures.delete(query.data.match) });
      }
      return send(res, 200, { captures: captures.list(query.data.match, query.data.since) });
    }
    const body = /^\/([^/]+)\/body$/.exec(rest);
    if (!body || req.method !== 'GET') return send(res, 404, { error: 'not found' });
    const found = captures.get(body[1] ?? '');
    if (!found) return send(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': found.body.length,
    });
    res.end(found.body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://simulator');
    const path = url.pathname;
    if (path.startsWith(CAPTURE_PREFIX)) return capture(req, res, url);
    if (path.startsWith(EVENT_WEBHOOK_PREFIX)) return eventWebhook(req, res, url);
    if (path === BEHAVIOUR_API) return behaviour(req, res, url);
    if (path === CAPTURES_API || path.startsWith(`${CAPTURES_API}/`)) {
      return readBack(req, res, url);
    }
    if (req.method === 'GET' && path === '/health') return send(res, 200, { status: 'ok' });
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    if (path === '/runs') {
      const result = await run(await readBody(req));
      return send(res, result.status, result.body);
    }
    if (webhookPaths.has(path)) {
      options.webhooks.record(path, await readBody(req), now());
      return send(res, 200, { received: true });
    }
    return send(res, 404, { error: 'not found' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) res.end();
      else send(res, error instanceof BodyTooLarge ? 413 : 500, { error: 'request failed' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${options.host}:${port}`,
    port,
    // Idempotent: a second close waits for the first.
    close: () =>
      (closing ??= new Promise<void>((resolve, reject) => {
        for (const entry of delays) {
          clearTimeout(entry.timer);
          entry.resolve();
        }
        delays.clear();
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      })),
  };
}
