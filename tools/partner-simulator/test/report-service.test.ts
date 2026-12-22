import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { chaosDocuments } from '../src/personas/chaos.ts';
import { retailcoDocument } from '../src/personas/retailco.ts';
import {
  formatReport,
  mismatchCount,
  type RunReport,
  runReportSchema,
  SYMPTOMS,
} from '../src/report.ts';
import { runPersona, runPersonas } from '../src/runner.ts';
import { MAX_BODY_BYTES, startSimulatorService } from '../src/service.ts';
import { WebhookInbox } from '../src/webhook.ts';
import { bigbox, chaos, logged, onCleanup, retailco, tempDir, testContext } from './helpers.ts';

describe('run report (AC9)', () => {
  it('AC9 names failures by persona, scenario and symptom only, never by payload content', async () => {
    const root = await tempDir();
    const ctx = testContext(root, { seed: 'report-seed' });
    const personas = [
      retailco(),
      bigbox(),
      chaos({ scenarios: ['reused-control-number', 'rejecting-ack'] }),
    ];
    const report = await runPersonas(personas, ctx);
    expect(report.ok).toBe(false);
    const text = formatReport(report);
    const json = JSON.stringify(report);
    expect(text).toContain('     retailco / orders-invoic-contrl / missing CONTRL');
    expect(text).toContain('     bigbox / po-855-856-810-997 / missing 997');
    expect(text).toContain('     chaos / rejecting-ack / nothing to acknowledge');
    expect(text).toMatch(/^ok {3}chaos reused-control-number: sent 2/m);
    // Nothing from the documents sent: no file names, control references, segments or values.
    const sent = retailcoDocument(personas[0] as ReturnType<typeof retailco>, 'report-seed', 0);
    const docs = chaosDocuments(personas[2] as ReturnType<typeof chaos>, 'report-seed');
    for (const secret of [
      sent.name,
      sent.ref,
      'UNB',
      'ISA',
      'PO',
      docs.reused[0]?.ref ?? '?',
      'RETAILCO',
    ]) {
      expect(text).not.toContain(secret);
      expect(json).not.toContain(secret);
    }
    // Every reported symptom comes from the fixed catalogue.
    expect(runReportSchema.parse(report)).toEqual(report);
    for (const p of report.personas) {
      for (const s of p.scenarios) for (const m of s.mismatches) expect(SYMPTOMS).toContain(m);
    }
  });

  it('AC9 groups repeated symptoms and counts mismatches', () => {
    const report: RunReport = {
      seed: '1',
      startedAt: '2026-12-21T00:00:00.000Z',
      durationMs: 1500,
      ok: false,
      personas: [
        {
          persona: 'retailco',
          scenarios: [
            {
              scenario: 's',
              sent: 2,
              expected: 4,
              received: 2,
              mismatches: ['missing CONTRL', 'missing CONTRL', 'missing INVOIC'],
              durationMs: 1000,
            },
          ],
        },
      ],
    };
    expect(mismatchCount(report)).toBe(3);
    const text = formatReport(report);
    expect(text).toContain('retailco / s / missing CONTRL (x2)\n');
    expect(text).toContain('3 mismatches in 1.5s');
    const one = {
      ...report,
      personas: [
        {
          ...report.personas[0],
          persona: 'retailco' as const,
          scenarios: [
            {
              ...report.personas[0]?.scenarios[0],
              scenario: 's',
              sent: 1,
              expected: 1,
              received: 0,
              durationMs: 1,
              mismatches: ['missing CONTRL' as const],
            },
          ],
        },
      ],
    };
    expect(formatReport(one)).toContain('1 mismatch in');
    expect(formatReport({ ...report, ok: true, personas: [] })).toContain(
      'all personas passed in 1.5s',
    );
  });

  it('AC9 a persona that throws is reported as a symptom', async () => {
    const ctx = testContext(await tempDir(), {
      openSftp: async () => {
        throw new Error('payload UNB+secret');
      },
    });
    // RetailCo turns a failed connection into a symptom itself; a throwing clock cannot be.
    const broken = { ...ctx, clock: { ...ctx.clock, sleep: () => Promise.reject(new Error('x')) } };
    const report = await runPersona(bigbox(), broken);
    expect(report.scenarios).toEqual([
      expect.objectContaining({ scenario: 'run', mismatches: ['persona failed to run'] }),
    ]);
  });

  it('AC9 a persona that throws is logged by error class and code, never by message', async () => {
    const ctx = testContext(await tempDir());
    const failing = (error: unknown) => ({
      ...ctx,
      clock: { ...ctx.clock, sleep: () => Promise.reject(error) },
    });
    const coded = Object.assign(new TypeError('payload ISA*00*secret'), { code: 'ECONNRESET' });
    await runPersona(bigbox(), failing(coded));
    await runPersona(bigbox(), failing('payload UNB+secret'));
    expect(logged).toEqual([
      {
        level: 'error',
        msg: 'persona failed to run',
        persona: 'bigbox',
        errorClass: 'TypeError',
        code: 'ECONNRESET',
      },
      { level: 'error', msg: 'persona failed to run', persona: 'bigbox', errorClass: 'string' },
    ]);
    expect(JSON.stringify(logged)).not.toContain('secret');
  });

  it('AC9 a report read back accepts catalogued symptoms and rejects free text', () => {
    const report: RunReport = {
      seed: '1',
      startedAt: '2026-12-21T00:00:00.000Z',
      durationMs: 10,
      ok: false,
      personas: [
        {
          persona: 'bigbox',
          scenarios: [
            {
              scenario: 'po-855-856-810-997',
              sent: 1,
              expected: 4,
              received: 3,
              mismatches: ['missing 997', SYMPTOMS[0]],
              durationMs: 10,
            },
          ],
        },
      ],
    };
    expect(runReportSchema.parse(report)).toEqual(report);
    const scenario = report.personas[0]?.scenarios[0];
    const leaked = {
      ...report,
      personas: [
        {
          persona: 'bigbox',
          scenarios: [{ ...scenario, mismatches: ['ISA*00*payload value'] }],
        },
      ],
    };
    const result = runReportSchema.safeParse(leaked);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual([
      'personas.0.scenarios.0.mismatches.0',
    ]);
    expect(runReportSchema.safeParse({ ...report, personas: [{ persona: 'acme' }] }).success).toBe(
      false,
    );
  });
});

function post(
  url: string,
  path: string,
  body: string | Buffer,
  method = 'POST',
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request(
      new URL(path, url),
      { method, headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('simulator service', () => {
  async function service(slow = false) {
    const root = await tempDir();
    const webhooks = new WebhookInbox(2);
    const p = bigbox({
      timing: { responseTimeoutSeconds: slow ? 0.5 : 0, pollIntervalMs: 10, settleMs: 0 },
    });
    const s = await startSimulatorService({
      host: '127.0.0.1',
      port: 0,
      personas: [p, { ...(await import('./helpers.ts')).flatfile() }],
      webhooks,
      context: (seed) => testContext(root, { seed, webhooks }),
      defaultSeed: () => 'default-seed',
      now: () => 1000,
    });
    onCleanup(() => s.close());
    return { s, webhooks };
  }

  it('AC7 answers the health check, records webhooks and runs personas', async () => {
    const { s, webhooks } = await service();
    expect(await post(s.url, '/health', '', 'GET')).toEqual({
      status: 200,
      json: { status: 'ok' },
    });
    expect(await post(s.url, '/webhooks/flatfile', '{"orderNumber":"1"}')).toEqual({
      status: 200,
      json: { received: true },
    });
    await post(s.url, '/webhooks/flatfile', '2');
    await post(s.url, '/webhooks/flatfile', '3');
    expect(webhooks.since('/webhooks/flatfile', 0).map((d) => d.body.toString())).toEqual([
      '2',
      '3',
    ]);
    expect(webhooks.since('/webhooks/flatfile', 1001)).toEqual([]);
    const run = await post(s.url, '/runs', JSON.stringify({ personas: ['bigbox'] }));
    expect(run.status).toBe(200);
    expect(runReportSchema.parse(run.json)).toMatchObject({ seed: 'default-seed', ok: false });
    const named = await post(s.url, '/runs', JSON.stringify({ personas: ['bigbox'], seed: 'x1' }));
    expect(named.json).toMatchObject({ seed: 'x1' });
  });

  it('rejects bad requests, unknown paths, oversized bodies and a second concurrent run', async () => {
    const { s } = await service(true);
    expect((await post(s.url, '/runs', 'not json')).status).toBe(400);
    expect((await post(s.url, '/runs', JSON.stringify({ seed: 'bad seed!' }))).status).toBe(400);
    expect((await post(s.url, '/runs', JSON.stringify({ personas: ['retailco'] }))).status).toBe(
      400,
    );
    expect((await post(s.url, '/runs', '')).json).toMatchObject({
      personas: [{ persona: 'bigbox' }, { persona: 'flatfile' }],
    });
    expect((await post(s.url, '/nothing', '{}')).status).toBe(404);
    expect((await post(s.url, '/health', '', 'PUT')).status).toBe(404);
    expect((await post(s.url, '/webhooks/flatfile', Buffer.alloc(MAX_BODY_BYTES + 1))).status).toBe(
      413,
    );
    const first = post(s.url, '/runs', JSON.stringify({ personas: ['bigbox'] }));
    await new Promise((r) => setTimeout(r, 50));
    expect((await post(s.url, '/runs', JSON.stringify({ personas: ['bigbox'] }))).status).toBe(409);
    expect((await first).status).toBe(200);
  });
});
