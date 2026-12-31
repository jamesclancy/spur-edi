import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { CaptureSummary } from '../src/capture.ts';
import { startSimulatorService } from '../src/service.ts';
import { WebhookInbox } from '../src/webhook.ts';
import { onCleanup } from './helpers.ts';

// WP-837 deliverable 3 (CR-093 section 2): the event webhook receiver records each POST under a
// scenario's own path with its headers and body, in memory, for the holdout runner to verify.

function call(url: string, path: string, method: string, body?: string, headers = {}) {
  return new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    const req = request(new URL(path, url), { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function service() {
  const s = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [],
    webhooks: new WebhookInbox(),
    context: () => {
      throw new Error('no persona runs here');
    },
    now: () => 5000,
  });
  onCleanup(() => s.close());
  return s.url;
}

describe('WP-837 event webhook receiver', () => {
  it('REQ-SEC-017 WP-837 records a POST per scenario path with its signing headers and body', async () => {
    const url = await service();
    const body = '{"version":1,"events":[]}';
    const sent = await call(url, '/event-webhooks/scn-a/0', 'POST', body, {
      'content-type': 'application/json',
      'spur-webhook-signature': 'v1=abc',
    });
    expect(sent.status).toBe(200);
    await call(url, '/event-webhooks/scn-b/0', 'POST', '{}');
    const listed = JSON.parse(
      (await call(url, '/_captures?prefix=/event-webhooks/scn-a/', 'GET')).body.toString('utf8'),
    ) as { captures: CaptureSummary[] };
    expect(listed.captures).toHaveLength(1);
    const [one] = listed.captures;
    expect(one).toMatchObject({ path: '/event-webhooks/scn-a/0', receivedAt: 5000 });
    expect(one?.headers['spur-webhook-signature']).toBe('v1=abc');
    const read = await call(url, `/_captures/${one?.id}/body`, 'GET');
    expect(read.body.toString('utf8')).toBe(body);
    // Deleted with the scenario's prefix; the other scenario's request stays.
    await call(url, '/_captures?prefix=/event-webhooks/scn-a/', 'DELETE');
    const left = JSON.parse(
      (await call(url, '/_captures?prefix=/event-webhooks/', 'GET')).body.toString('utf8'),
    ) as { captures: CaptureSummary[] };
    expect(left.captures.map((c) => c.path)).toEqual(['/event-webhooks/scn-b/0']);
  });

  it('WP-837 answers other methods 405', async () => {
    const url = await service();
    expect((await call(url, '/event-webhooks/scn-a/0', 'PUT', '{}')).status).toBe(405);
  });
});
