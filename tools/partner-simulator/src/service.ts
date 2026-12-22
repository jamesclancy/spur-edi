import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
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

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

/**
 * The long-running `spur-sim serve` (Q-013): `GET /health` for the compose health check, the
 * personas' webhook paths (FlatFile Inc's `http-out` target), and `POST /runs` to run personas
 * once and return the report. One run at a time.
 */
export async function startSimulatorService(options: ServiceOptions): Promise<SimulatorService> {
  const now = options.now ?? systemClock.now;
  const webhookPaths = new Set(
    options.personas.flatMap((p) => (p.persona === 'flatfile' ? [p.channel.webhookPath] : [])),
  );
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

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://simulator').pathname;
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
  return {
    url: `http://${options.host}:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
