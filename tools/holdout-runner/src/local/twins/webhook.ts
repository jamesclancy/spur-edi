import { z } from 'zod';
import { bounded } from '../../abort.ts';
import { SetupError, type WebhookRequest, type WebhookTwin } from '../../target.ts';
import type { Fetch, RequestBounds } from '../api.ts';

// The webhook twin (WP-837, CR-093 section 2): the partner simulator's event webhook receiver,
// under `/event-webhooks/<scenario token>/<subscription index>`, read back through `/_captures`
// with the exact path, so another scenario's requests are never read. Bodies are read once and
// kept for the run, in memory only. Failures name the operation only, never the URL.

export interface WebhookTwinOptions {
  /** Base URL of the partner simulator (`SPUR_HOLDOUT_HTTP_TWIN_URL`, or the aws config's). */
  twinUrl: string;
  /** The scenario's `{scenario}` token: its own path. */
  scenario: string;
  fetch?: Fetch;
  bounds?: RequestBounds;
}

const listSchema = z.object({
  captures: z.array(
    z.object({
      id: z.string().min(1),
      headers: z.record(z.string(), z.string()).default({}),
      receivedAt: z.number(),
    }),
  ),
});

export function createWebhookTwin(options: WebhookTwinOptions): WebhookTwin {
  const fetchFn = options.fetch ?? fetch;
  const base = new URL(options.twinUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const prefix = `${basePath}/event-webhooks/${encodeURIComponent(options.scenario)}/`;
  const api = `${base.origin}${basePath}/_captures`;
  /** Bodies by capture id: read once. */
  const bodies = new Map<string, Uint8Array>();

  const call = (what: string, url: string, init: RequestInit = {}) =>
    bounded(`the webhook twin (${what})`, options.bounds ?? {}, async (signal) => {
      let response: Response;
      try {
        response = await fetchFn(url, { ...init, signal });
      } catch {
        throw new SetupError(`the webhook twin did not answer (${what})`);
      }
      if (!response.ok)
        throw new SetupError(`the webhook twin answered ${response.status} (${what})`);
      return response;
    });

  return {
    url: (index) => `${base.origin}${prefix}${index}`,
    async received(index): Promise<WebhookRequest[]> {
      const path = encodeURIComponent(`${prefix}${index}`);
      const listed = listSchema.safeParse(await (await call('list', `${api}?path=${path}`)).json());
      if (!listed.success) throw new SetupError('the webhook twin answered an unexpected list');
      const out: WebhookRequest[] = [];
      for (const capture of listed.data.captures) {
        let body = bodies.get(capture.id);
        if (body === undefined) {
          const read = await call('read', `${api}/${encodeURIComponent(capture.id)}/body`);
          body = new Uint8Array(await read.arrayBuffer());
          bodies.set(capture.id, body);
        }
        out.push({ headers: capture.headers, body, receivedAt: capture.receivedAt });
      }
      return out;
    },
    async clear() {
      bodies.clear();
      await call('clear', `${api}?prefix=${encodeURIComponent(prefix)}`, { method: 'DELETE' });
    },
  };
}
