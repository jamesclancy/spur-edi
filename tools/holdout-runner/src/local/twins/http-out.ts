import { z } from 'zod';
import type { OutboundFile } from '../../target.ts';
import type { Fetch } from '../api.ts';
import {
  guardDriver,
  notEmpty,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  twinError,
  twinSettings,
} from './driver.ts';

/** The compose partner simulator (docker/compose.yaml `partner-simulator`). */
export const DEFAULT_HTTP_TWIN_URL = 'http://127.0.0.1:4980';

export interface HttpOutTwinOptions {
  /** Base URL of the partner-simulator HTTP twin (`SPUR_HOLDOUT_HTTP_TWIN_URL`). */
  twinUrl: string;
  fetch?: Fetch;
  /** WP-608j: the operation and close bounds of the driver's calls. */
  bounds?: TwinCallBounds;
}

const settingsSchema = z.looseObject({ url: z.string().min(1) });

/** One capture as `GET /_captures` lists it (WP-408b); the rest of the summary is not read. */
const capturesSchema = z.object({
  captures: z.array(
    z.object({
      id: z.string().min(1),
      method: z.string().min(1).optional(),
      path: z.string(),
      query: z.string().default(''),
      headers: z.record(z.string(), z.string()).default({}),
      // WP-408c: the status the request was answered with; `null` when it was dropped.
      answeredStatus: z.number().nullable().optional(),
    }),
  ),
});
type CaptureSummary = z.infer<typeof capturesSchema>['captures'][number];

/** The `filename` parameter of a `Content-Disposition` value (`filename*` first, RFC 6266). */
export function dispositionFileName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;\s]+)/i.exec(value);
  if (extended?.[2] !== undefined) {
    try {
      const name = decodeURIComponent(extended[2]);
      if (name !== '') return name;
    } catch {
      // Not percent-encoded as it should be: the plain parameter decides.
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(value);
  const name = plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2];
  return name === undefined || name === '' ? undefined : name;
}

/**
 * The file name of the capture at `position` (1-based, oldest first) on a channel's path: the
 * `filename` query parameter, else the `Content-Disposition` file name, else the position
 * (CR-037 section 6).
 */
// SPEC-Q-336 point 3: the same rule for format 1.
export function captureFileName(
  capture: Pick<CaptureSummary, 'query' | 'headers'>,
  position: number,
): string {
  const query = new URLSearchParams(capture.query).get('filename');
  if (query !== null && query !== '') return query;
  return dispositionFileName(capture.headers['content-disposition']) ?? String(position);
}

/**
 * True for a capture the twin answered as a delivery: with a `2xx` status, or by a simulator from
 * before WP-408c. A request a `status` fault answered is an attempt, not an outbound file (WP-314n).
 */
const delivered = (c: CaptureSummary): boolean =>
  c.answeredStatus === undefined ||
  (c.answeredStatus !== null && c.answeredStatus >= 200 && c.answeredStatus < 300);

/**
 * The `http-out` twin (WP-314d): the requests the partner-simulator HTTP twin captured on the
 * path of the channel's `url` (WP-408b), read back through `/_captures`. The `url` must lie under
 * the twin's capture prefix. Only captures on exactly that path are read, so another scenario's
 * path, even one below this one, is never read.
 */
export function createHttpOutDriver(options: HttpOutTwinOptions): TwinDriver {
  const fetchFn = options.fetch ?? fetch;
  const base = new URL(options.twinUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const capturePrefix = `${basePath}/capture/`;
  const api = `${base.origin}${basePath}/_captures`;
  // WP-717: on exactly the channel's path, as captures are read (WP-408d).
  const behaviourOf = (channel: TwinChannel) =>
    `${api}/behaviour?path=${encodeURIComponent(pathOf(channel))}`;

  const pathOf = (channel: TwinChannel): string => {
    const { url } = twinSettings(channel, settingsSchema);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw twinError(channel, 'url is not on the HTTP twin');
    }
    if (parsed.origin !== base.origin || !parsed.pathname.startsWith(capturePrefix)) {
      throw twinError(channel, 'url is not on the HTTP twin');
    }
    return parsed.pathname;
  };

  /** One call to the read-back API; any failure names the step only, never the URL. */
  /** WP-717: a simulator before WP-717 refuses `?path=` on its behaviours API with `400`. */
  const OLD_TWIN =
    'the HTTP twin refused an exact-path status fault (the partner simulator may predate WP-717)';

  async function call(
    channel: TwinChannel,
    what: string,
    url: string,
    init?: RequestInit,
    on400?: string,
  ) {
    let response: Response;
    try {
      response = await fetchFn(url, init);
    } catch {
      throw twinError(channel, 'the HTTP twin could not be reached');
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      if (response.status === 400 && on400 !== undefined) throw twinError(channel, on400);
      throw twinError(channel, `the HTTP twin failed to ${what}`);
    }
    return response;
  }

  async function captures(channel: TwinChannel, path: string): Promise<CaptureSummary[]> {
    // WP-408d: `path` takes only this exact path, never a longer one (`/capture/ab`).
    const response = await call(channel, 'list', `${api}?path=${encodeURIComponent(path)}`);
    const parsed = capturesSchema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw twinError(channel, 'the HTTP twin failed to list');
    return parsed.data.captures;
  }

  const driver: TwinDriver = {
    needsSecret: false,
    claimKey: (channel) => `http-out:${base.origin}${pathOf(channel)}`,
    async prepare(channel) {
      if ((await captures(channel, pathOf(channel))).length > 0) throw notEmpty(channel);
    },
    async drop(channel) {
      throw twinError(channel, 'http-out is not an inbound type');
    },
    async list(channel): Promise<OutboundFile[]> {
      const found = (await captures(channel, pathOf(channel))).filter(delivered);
      const files: OutboundFile[] = [];
      for (const [i, capture] of found.entries()) {
        const response = await call(
          channel,
          'read a capture',
          `${api}/${encodeURIComponent(capture.id)}/body`,
        );
        files.push({
          name: captureFileName(capture, i + 1),
          bytes: Buffer.from(await response.arrayBuffer()),
          // Header names arrive lower-cased (WP-408b); values are compared, never printed.
          ...(capture.method === undefined
            ? {}
            : { http: { method: capture.method.toUpperCase(), headers: capture.headers } }),
        });
      }
      return files;
    },
    // WP-408d: deletes the captures of exactly this path, so a scenario running at the same time
    // on a longer path (`/capture/ab` beside `/capture/a`) keeps its own.
    async clean(channel) {
      await call(channel, 'clean', `${api}?path=${encodeURIComponent(pathOf(channel))}`, {
        method: 'DELETE',
      });
    },
    // CR-037 section 11: `status` faults on the channel's path, through the WP-408c behaviours,
    // set on that exact path (WP-717): a channel on a longer path (`/capture/a/b`) is not faulted.
    statusFault: {
      async set(channel, status, times) {
        await call(
          channel,
          'set a status fault',
          behaviourOf(channel),
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ status, times: times ?? null }),
          },
          OLD_TWIN,
        );
      },
      async clear(channel) {
        await call(
          channel,
          'clear a status fault',
          behaviourOf(channel),
          { method: 'DELETE' },
          OLD_TWIN,
        );
      },
    },
    // CR-037 section 5: `{twin.url}` is the twin's base URL; channels bind `url` below it.
    tokens: () => ({ url: `${base.origin}${basePath}` }),
    async close() {},
  };
  return guardDriver(driver, options.bounds);
}
