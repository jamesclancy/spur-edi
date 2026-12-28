import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { z } from 'zod';
import { type OutboundFile, SetupError } from '../../target.ts';
import {
  guardDriver,
  notEmpty,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  twinError,
  twinSettings,
} from './driver.ts';

/** The compose `mailpit` service's HTTP API (WP-406b). */
export const DEFAULT_MAILPIT_API_URL = 'http://127.0.0.1:8025';

/** One message of a Mailpit search, as far as the driver reads it. */
export interface MailpitSummary {
  id: string;
  /** Addresses of the `To` header. */
  to: string[];
  /** When Mailpit received the message (ISO 8601), to list the oldest first. */
  created: string;
}

/** One attachment of a Mailpit message. */
export interface MailpitAttachment {
  partId: string;
  fileName: string;
}

/** The part of the Mailpit API the driver uses; unit tests pass an in-memory stand-in. */
export interface MailpitClient {
  /** Every message Mailpit finds for `to:<address>`. */
  search(address: string): Promise<MailpitSummary[]>;
  attachments(id: string): Promise<MailpitAttachment[]>;
  part(id: string, partId: string): Promise<Uint8Array>;
  /** Deletes the given messages; never called with none (an empty list deletes every message). */
  delete(ids: readonly string[]): Promise<void>;
}

/** What a Mailpit connection is made from: the API URL and the CA an `https` URL is checked with. */
export interface MailpitClientOptions {
  apiUrl: string;
  caCertificate?: string | undefined;
  timeoutMs: number;
}

export type MailpitClientFactory = (options: MailpitClientOptions) => MailpitClient;

export interface SmtpTwinOptions {
  /** The Mailpit API base URL. Default `DEFAULT_MAILPIT_API_URL`. */
  apiUrl?: string;
  client?: MailpitClientFactory;
  /** WP-608j: the operation and close bounds of the driver's calls. */
  bounds?: TwinCallBounds;
}

const settingsSchema = z.looseObject({
  to: z.array(z.string().min(1)).min(1),
  caCertificate: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().default(30_000),
});

const searchSchema = z.object({
  messages_count: z.number().int().nonnegative(),
  messages: z.array(
    z.looseObject({
      ID: z.string().min(1),
      Created: z.string().default(''),
      To: z
        .array(z.looseObject({ Address: z.string() }))
        .nullish()
        .transform((to) => to ?? []),
    }),
  ),
});

const messageSchema = z.looseObject({
  Attachments: z
    .array(z.looseObject({ PartID: z.string().min(1), FileName: z.string() }))
    .nullish()
    .transform((a) => a ?? []),
});

/** Most messages one search page returns. */
const PAGE = 250;

/** A failed Mailpit call; its message holds the status only, never a URL or a body. */
class MailpitError extends Error {}

/**
 * The real Mailpit API over `node:http` or `node:https`. SPEC-Q-495 point 1: an `https` URL is
 * checked against the channel's CA with TLS 1.2 or later; `env.ts` lets `http` through only for a
 * local endpoint.
 */
export const mailpitHttpClient: MailpitClientFactory = ({ apiUrl, caCertificate, timeoutMs }) => {
  const base = new URL(apiUrl);
  const secure = base.protocol === 'https:';
  const call = (method: string, path: string, body?: unknown): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const url = new URL(path, base);
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const options = {
        method,
        timeout: timeoutMs,
        headers: {
          accept: 'application/json',
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': payload.length }),
        },
      };
      const onResponse = (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 299) reject(new MailpitError(`status ${status}`));
          else resolve(Buffer.concat(chunks));
        });
      };
      const req = secure
        ? httpsRequest(
            url,
            {
              ...options,
              rejectUnauthorized: true,
              minVersion: 'TLSv1.2',
              ...(caCertificate === undefined ? {} : { ca: caCertificate }),
            },
            onResponse,
          )
        : httpRequest(url, options, onResponse);
      req.on('timeout', () => req.destroy(new MailpitError('timeout')));
      req.on('error', reject);
      req.end(payload);
    });
  const json = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
    const parsed = schema.safeParse(JSON.parse((await call('GET', path)).toString('utf8')));
    if (!parsed.success) throw new MailpitError('unexpected answer');
    return parsed.data;
  };
  const prefix = base.pathname.replace(/\/+$/, '');
  return {
    async search(address) {
      const found: MailpitSummary[] = [];
      for (let start = 0; ; ) {
        const query = new URLSearchParams({
          query: `to:"${address}"`,
          start: String(start),
          limit: String(PAGE),
        });
        const page = await json(`${prefix}/api/v1/search?${query}`, searchSchema);
        for (const m of page.messages) {
          found.push({ id: m.ID, created: m.Created, to: m.To.map((t) => t.Address) });
        }
        start += page.messages.length;
        if (page.messages.length === 0 || start >= page.messages_count) return found;
      }
    },
    async attachments(id) {
      const message = await json(
        `${prefix}/api/v1/message/${encodeURIComponent(id)}`,
        messageSchema,
      );
      return message.Attachments.map((a) => ({ partId: a.PartID, fileName: a.FileName }));
    },
    part: (id, partId) =>
      call(
        'GET',
        `${prefix}/api/v1/message/${encodeURIComponent(id)}/part/${encodeURIComponent(partId)}`,
      ),
    async delete(ids) {
      if (ids.length === 0) return;
      await call('DELETE', `${prefix}/api/v1/messages`, { IDs: ids });
    },
  };
};

/**
 * The names of a channel's attachments, oldest message first: each attachment by its file name, a
 * message without one as `(no attachment <n>)` so "No unexpected files" catches it, and a name seen
 * before as `<name> (<k>)` (SPEC-Q-495 point 2), so a file sent twice is two files.
 */
export function attachmentNames(messages: readonly (readonly string[])[]): string[][] {
  const seen = new Map<string, number>();
  let empty = 0;
  const unique = (name: string): string => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name} (${count})`;
  };
  return messages.map((names) =>
    names.length === 0 ? [`(no attachment ${++empty})`] : names.map((n) => unique(n)),
  );
}

/**
 * The `smtp` twin (WP-314e): Mailpit, read through its HTTP API. The channel's location is its
 * first `to` address; the driver reads and deletes only the messages addressed to it. Mailpit takes
 * any login, so the twin needs no secret. Failures name the channel and type only: never the
 * address, a subject or a message's content (AC6).
 */
export function createSmtpDriver(options: SmtpTwinOptions = {}): TwinDriver {
  const apiUrl = options.apiUrl ?? DEFAULT_MAILPIT_API_URL;
  const factory = options.client ?? mailpitHttpClient;

  const open = (channel: TwinChannel) => {
    const s = twinSettings(channel, settingsSchema);
    const address = (s.to[0] as string).toLowerCase();
    const client = factory({ apiUrl, caCertificate: s.caCertificate, timeoutMs: s.timeoutMs });
    return { client, address };
  };

  async function step<T>(
    channel: TwinChannel,
    what: string,
    work: (client: MailpitClient, address: string) => Promise<T>,
  ): Promise<T> {
    const { client, address } = open(channel);
    try {
      return await work(client, address);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw twinError(channel, `the smtp twin failed to ${what}`);
    }
  }

  /** The channel's messages, oldest first: Mailpit's `to:` search, kept to the `To` header. */
  const messages = async (client: MailpitClient, address: string) =>
    (await client.search(address))
      .filter((m) => m.to.some((t) => t.toLowerCase() === address))
      .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));

  const driver: TwinDriver = {
    needsSecret: false,
    claimKey(channel) {
      return `smtp:${open(channel).address}`;
    },
    prepare: (channel) =>
      step(channel, 'prepare the location', async (client, address) => {
        if ((await messages(client, address)).length > 0) throw notEmpty(channel);
      }),
    drop: async (channel) => {
      throw twinError(channel, 'the smtp twin takes no drops');
    },
    list: (channel) =>
      step(channel, 'list', async (client, address): Promise<OutboundFile[]> => {
        const found = await messages(client, address);
        const parts: MailpitAttachment[][] = [];
        for (const m of found) parts.push(await client.attachments(m.id));
        const names = attachmentNames(parts.map((p) => p.map((a) => a.fileName)));
        const files: OutboundFile[] = [];
        for (const [i, m] of found.entries()) {
          const attachments = parts[i] ?? [];
          const named = names[i] ?? [];
          if (attachments.length === 0) {
            files.push({ name: named[0] ?? '(no attachment)', bytes: new Uint8Array() });
            continue;
          }
          for (const [j, a] of attachments.entries()) {
            files.push({ name: named[j] ?? a.fileName, bytes: await client.part(m.id, a.partId) });
          }
        }
        return files;
      }),
    clean: (channel) =>
      step(channel, 'clean', async (client, address) => {
        const ids = (await messages(client, address)).map((m) => m.id);
        if (ids.length > 0) await client.delete(ids);
      }),
    async close() {},
  };
  return guardDriver(driver, options.bounds);
}
