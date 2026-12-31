// WP-913: the event webhooks and synchronous validate and translate pages. The guide's verifier is
// run against Spur's real signer (`@spur/channels`), the event example parses with the event
// schema, and the limits the pages state are the code's constants, so the pages cannot drift.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WEBHOOK_ANSWER_LIMIT_BYTES, WEBHOOK_HEADERS, webhookSignedHeaders } from '@spur/channels';
import {
  EDITYPES,
  RATE_LIMIT_DEFAULTS,
  WEBHOOK_DELIVERY_LOG,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_JOB_LIMITS,
  WEBHOOK_LIMITS,
  WEBHOOK_RETRY,
  webhookDeliveryId,
  webhookEventSchema,
} from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MAX_AGE_SECONDS, verifyWebhook } from '../../../docs/guide/integrate/verify-webhook.ts';
import { codeBlocks, plainText, section, tableColumn } from './guide-sources.ts';
import {
  answerKeys,
  DRY_RUN_SOURCE,
  interfaceKeys,
  numericConstant,
  PLACEHOLDER_SOURCE,
  repoFile,
  roleRow,
  SAMPLE_SOURCE,
  SYNC_SOURCE,
  stringConstant,
  WORKER_WEBHOOK_SOURCE,
  zodObjectKeys,
} from './integrate-sources.ts';
import { pageCodeProblems } from './recipes/recipe.ts';

const integrateDir = fileURLToPath(new URL('../../../docs/guide/integrate', import.meta.url));
const read = (file: string) => readFileSync(join(integrateDir, file), 'utf8');
const webhooks = read('webhooks.md');
const syncApi = read('sync-api.md');
const verifierSource = read('verify-webhook.ts');

/** The visibly fake secrets the webhooks page signs its example with (AC4). */
const PAGE_NEW_SECRET = 'EXAMPLE-new-secret-not-real';
const PAGE_OLD_SECRET = 'EXAMPLE-old-secret-not-real';

/** A secret shaped as Spur makes them: 32 random bytes, base64url (`newSigningSecret`). */
const realShapedSecret = () => randomBytes(32).toString('base64url');

/** The page's request example: headers in lower case, as Node gives them, and the raw body. */
function pageRequest(): { headers: Record<string, string>; body: string } {
  const [block] = codeBlocks(section(webhooks, 'The request')).filter((b) => b.lang === 'http');
  if (block === undefined) throw new Error('webhooks.md: no http block under "The request"');
  const [head, body] = block.text.split('\n\n');
  const headers: Record<string, string> = {};
  for (const line of (head as string).split('\n').slice(1)) {
    const colon = line.indexOf(':');
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { headers, body: body as string };
}

/** The signer's headers in lower case, as a receiver sees them. */
const lower = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

/** A delivery signed by Spur's real signer, at `timestamp`, with `secrets` (newest first). */
function signed(body: string, secrets: string[], timestamp: number) {
  const { events } = JSON.parse(body) as { events: z.infer<typeof webhookEventSchema>[] };
  const id = webhookDeliveryId({
    subscriptionId: '01941e00-1111-7222-8333-444455556666',
    firstAttemptAt: new Date(timestamp * 1000).toISOString(),
    events,
  });
  return {
    headers: lower(webhookSignedHeaders(id, timestamp, body, secrets)),
    body: Buffer.from(body),
  };
}

/** The request body the worker POSTs: `{ version: 1, events }` (WP-813). */
const deliveryBodySchema = z.strictObject({
  version: z.literal(1),
  events: z.array(webhookEventSchema).min(1).max(WEBHOOK_JOB_LIMITS.events),
});

/** Every key anywhere in a JSON value. */
const keysOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap(keysOf)
    : value !== null && typeof value === 'object'
      ? Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)])
      : [];

describe('WP-913 the guide verifier against the real signer', () => {
  const body = pageRequest().body;
  const now = 1_767_225_600;

  it('WP-913 AC1 REQ-SEC-017 the page shows the verifier file as it is, and it uses only node:crypto', () => {
    expect(pageCodeProblems(webhooks, new Map([['verify-webhook.ts', verifierSource]]))).toEqual(
      [],
    );
    const imports = [...verifierSource.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['node:crypto']);
  });

  it('WP-913 AC1 REQ-SEC-017 the verifier accepts a delivery signed by the real signer', () => {
    const secret = realShapedSecret();
    expect(verifyWebhook(signed(body, [secret], now), secret, now)).toBe(true);
    expect(verifyWebhook(signed(body, [secret], now), secret, now + 299)).toBe(true);
  });

  it('WP-913 AC1 REQ-SEC-017 during a rotation it accepts both signatures, with the old or the new secret', () => {
    const fresh = realShapedSecret();
    const old = realShapedSecret();
    const delivery = signed(body, [fresh, old], now);
    expect(delivery.headers['spur-webhook-signature']?.split(', ')).toHaveLength(2);
    expect(verifyWebhook(delivery, fresh, now + 10)).toBe(true);
    expect(verifyWebhook(delivery, old, now + 10)).toBe(true);
  });

  it('WP-913 AC1 REQ-SEC-017 it rejects a changed body, a wrong secret and a missing header', () => {
    const secret = realShapedSecret();
    const delivery = signed(body, [secret], now);
    const changed = Buffer.from(body.replace('PO-1001', 'PO-1002'));
    expect(verifyWebhook({ ...delivery, body: changed }, secret, now)).toBe(false);
    expect(verifyWebhook(delivery, realShapedSecret(), now)).toBe(false);
    expect(verifyWebhook(delivery, `${secret}x`, now)).toBe(false);
    for (const name of Object.values(WEBHOOK_HEADERS)) {
      const headers = { ...delivery.headers, [name.toLowerCase()]: undefined };
      expect(verifyWebhook({ ...delivery, headers }, secret, now), name).toBe(false);
    }
    const garbled = { ...delivery.headers, 'spur-webhook-signature': 'v1=zz, v2=00' };
    expect(verifyWebhook({ ...delivery, headers: garbled }, secret, now)).toBe(false);
  });

  it('WP-913 AC1 REQ-SEC-017 it rejects a timestamp older than 5 minutes, or one far ahead', () => {
    expect(MAX_AGE_SECONDS).toBe(5 * 60);
    const secret = realShapedSecret();
    const delivery = signed(body, [secret], now);
    expect(verifyWebhook(delivery, secret, now + MAX_AGE_SECONDS)).toBe(true);
    expect(verifyWebhook(delivery, secret, now + MAX_AGE_SECONDS + 1)).toBe(false);
    expect(verifyWebhook(delivery, secret, now - MAX_AGE_SECONDS - 1)).toBe(false);
    // A timestamp re-signed by an attacker without the secret fails the signature instead.
    const stale = { ...delivery.headers, 'spur-webhook-timestamp': String(now + 600) };
    expect(verifyWebhook({ ...delivery, headers: stale }, secret, now + 600)).toBe(false);
  });

  it('WP-913 AC1 REQ-SEC-017 the request example carries the real signer’s two signatures for the page secrets', () => {
    const request = pageRequest();
    const id = request.headers['spur-webhook-id'] as string;
    const timestamp = Number(request.headers['spur-webhook-timestamp']);
    const expected = lower(
      webhookSignedHeaders(id, timestamp, request.body, [PAGE_NEW_SECRET, PAGE_OLD_SECRET]),
    );
    expect(request.headers).toMatchObject(expected);
    const delivery = { headers: request.headers, body: Buffer.from(request.body) };
    expect(verifyWebhook(delivery, PAGE_NEW_SECRET, timestamp + 1)).toBe(true);
    expect(verifyWebhook(delivery, PAGE_OLD_SECRET, timestamp + 1)).toBe(true);
    expect(request.headers['content-type']).toBe('application/json');
  });
});

describe('WP-913 the event webhooks page', () => {
  it('WP-913 AC2 REQ-API-016 the event example parses with the event schema and holds no payload', () => {
    const [example] = codeBlocks(section(webhooks, 'The request body')).filter(
      (b) => b.lang === 'json',
    );
    const parsed = deliveryBodySchema.parse(JSON.parse(example?.text ?? 'null'));
    expect(parsed).toEqual(JSON.parse(pageRequest().body));
    for (const key of ['payload', 'body', 'content', 'data', 'tree', 'message', 'details']) {
      expect(keysOf(parsed), key).not.toContain(key);
    }
    expect(repoFile(WORKER_WEBHOOK_SOURCE)).toContain(
      'JSON.stringify({ version: 1, events: job.events })',
    );
  });

  it('WP-913 AC2 REQ-API-016 the event types and fields tables equal the schema', () => {
    expect(tableColumn(section(webhooks, 'Event types'), 0)).toEqual([...WEBHOOK_EVENT_TYPES]);
    expect(tableColumn(section(webhooks, 'Event fields'), 0)).toEqual(
      Object.keys(webhookEventSchema.shape),
    );
  });

  it('WP-913 AC1 REQ-SEC-017 REQ-API-016 the limits the page states equal the code constants', () => {
    const timeoutMs = numericConstant(WORKER_WEBHOOK_SOURCE, 'WEBHOOK_TIMEOUT_MS');
    expect(tableColumn(section(webhooks, 'Limits'), 1)).toEqual([
      `${timeoutMs / 1000} seconds`,
      `${WEBHOOK_ANSWER_LIMIT_BYTES / 1024} KiB`,
      `${MAX_AGE_SECONDS / 60} minutes`,
      `${WEBHOOK_RETRY.firstDelaySeconds} seconds, doubling, at most ${WEBHOOK_RETRY.maxDelaySeconds / 60} minutes`,
      `${WEBHOOK_RETRY.windowHours} hours`,
      `${WEBHOOK_DELIVERY_LOG.ttlSeconds / 86_400} days`,
      `${WEBHOOK_LIMITS.rotationHours} hours`,
      `${WEBHOOK_JOB_LIMITS.events}`,
      `${WEBHOOK_LIMITS.subscriptions}`,
    ]);
  });

  it('WP-913 deliverable 1 REQ-SEC-012 the page covers setup, the secret, destinations and test events', () => {
    const setup = plainText(section(webhooks, 'Set up a subscription'));
    for (const phrase of ['Add subscription', 'Set URL', 'Rotate secret', 'shown once']) {
      expect(setup, phrase).toContain(phrase);
    }
    const rules = plainText(section(webhooks, 'Destination rules'));
    for (const phrase of ['public addresses', 'redirect', 'https', 'refused']) {
      expect(rules, phrase).toContain(phrase);
    }
    const test = plainText(section(webhooks, 'Send a test event'));
    expect(test).toContain('Send test event');
    expect(test).toContain('"test": true');
    const answer = plainText(section(webhooks, 'What your receiver answers'));
    expect(answer).toMatch(/2xx/);
    expect(answer).toMatch(/at least once/);
  });
});

// SPEC-Q-1190: the endpoints export no answer schemas, so these strict schemas are the page's
// contract, and their keys are checked against the source declarations below.
const issueSchema = z.strictObject({
  code: z.string().min(1),
  severity: z.enum(['error', 'warning']),
  message: z.string(),
  recordId: z.string().nullable(),
  path: z.string().nullable(),
  field: z.string().nullable(),
  segment: z.int().nullable(),
  byteOffset: z.int().nullable(),
});
const outputSchema = z.strictObject({
  editype: z.enum(EDITYPES),
  messageType: z.string().nullable(),
  contentType: z.string().min(1),
  encoding: z.enum(['utf8', 'base64']),
  body: z.string(),
});
const validateAnswerSchema = z.strictObject({
  ok: z.boolean(),
  documents: z.int().nonnegative(),
  issues: z.array(issueSchema),
});
const translateAnswerSchema = z.strictObject({
  ok: z.boolean(),
  documents: z.int().nonnegative(),
  issues: z.array(issueSchema),
  outputs: z.array(outputSchema),
  placeholders: z.literal(true),
});
const refusalSchema = z.looseObject({ code: z.string().min(1), message: z.string().min(1) });
const code = z.string().min(1).max(100);
const validateQuerySchema = z.strictObject({
  grammar: code,
  version: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .optional(),
});
const translateQuerySchema = z.strictObject({ route: code, channel: code.optional() });

/** The json blocks of a section of the sync page. */
const jsonIn = (heading: string) =>
  codeBlocks(section(syncApi, heading))
    .filter((b) => b.lang === 'json')
    .map((b) => JSON.parse(b.text) as unknown);

/** The URLs of the curl commands in the page. */
const curlUrls = (): URL[] =>
  codeBlocks(section(syncApi, 'Synchronous validate and translate API'))
    .filter((b) => b.lang === 'sh')
    .flatMap((b) =>
      [...b.text.matchAll(/"(https:\/\/[^"]+)"/g)].map((m) => new URL(m[1] as string)),
    );

describe('WP-913 the synchronous validate and translate page', () => {
  it('WP-913 AC3 SPEC-Q-1190 the page schemas have the keys the code declares', () => {
    expect(Object.keys(issueSchema.shape)).toEqual(interfaceKeys(SAMPLE_SOURCE, 'SampleIssue'));
    expect(Object.keys(outputSchema.shape)).toEqual(interfaceKeys(DRY_RUN_SOURCE, 'SyncOutput'));
    expect(Object.keys(validateAnswerSchema.shape)).toEqual(answerKeys('validate'));
    expect(Object.keys(translateAnswerSchema.shape)).toEqual(answerKeys('translate'));
    expect(Object.keys(validateQuerySchema.shape)).toEqual(
      zodObjectKeys(SYNC_SOURCE, 'validateQuery'),
    );
    expect(Object.keys(translateQuerySchema.shape)).toEqual(
      zodObjectKeys(SYNC_SOURCE, 'translateQuery'),
    );
  });

  it('WP-913 AC3 REQ-API-015 the request examples parse with the query schemas', () => {
    const urls = curlUrls();
    const endpoints = urls.map((url) => /^\/sync\/[^/]+\/(validate|translate)$/.exec(url.pathname));
    expect(endpoints.map((m) => m?.[1])).toEqual(['validate', 'translate']);
    validateQuerySchema.parse(Object.fromEntries((urls[0] as URL).searchParams));
    translateQuerySchema.parse(Object.fromEntries((urls[1] as URL).searchParams));
  });

  it('WP-913 AC3 REQ-API-015 the answer examples parse with the answer schemas', () => {
    const validate = jsonIn('The validate answer');
    expect(validate.length).toBeGreaterThanOrEqual(2);
    for (const answer of validate) validateAnswerSchema.parse(answer);
    expect(validate.map((a) => (a as { ok: boolean }).ok)).toContain(false);
    const translate = jsonIn('The translate answer');
    expect(translate.length).toBeGreaterThanOrEqual(1);
    for (const answer of translate) translateAnswerSchema.parse(answer);
    const errors = jsonIn('Errors');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    for (const answer of errors) refusalSchema.parse(answer);
    expect(errors.map((e) => (e as { code: string }).code)).toContain('RATE_LIMITED');
  });

  it('WP-913 AC3 REQ-API-015 the limits the page states equal the code constants', () => {
    const body = numericConstant(SYNC_SOURCE, 'SYNC_MAX_BODY_BYTES');
    const budget = numericConstant(SYNC_SOURCE, 'SYNC_BUDGET_MS');
    const outputs = numericConstant(DRY_RUN_SOURCE, 'SYNC_MAX_OUTPUTS');
    const outputBytes = numericConstant(DRY_RUN_SOURCE, 'SYNC_MAX_OUTPUT_BYTES');
    const mib = (bytes: number) =>
      `${bytes / 1024 / 1024} MiB (${bytes.toLocaleString('en')} bytes)`;
    expect(tableColumn(section(syncApi, 'Limits'), 1)).toEqual([
      mib(body),
      `${budget / 1000} seconds`,
      `${outputs}`,
      mib(outputBytes),
      `${RATE_LIMIT_DEFAULTS.syncPerMinute}`,
    ]);
  });

  it('WP-913 AC3 REQ-API-015 the roles table equals the section 15 role matrix', () => {
    const table = section(syncApi, 'Roles');
    const columns = [1, 2, 3, 4].map((c) => tableColumn(table, c));
    const rows = [0, 1].map((r) => columns.map((col) => col[r]));
    expect(tableColumn(table, 0)).toEqual(['validate', 'translate']);
    expect(rows).toEqual([
      roleRow('Synchronous validate (P8)'),
      roleRow('Synchronous translate (P8)'),
    ]);
  });

  it('WP-913 REQ-API-015 REQ-API-014 the page says nothing is kept, envelope passwords are placeholders and no audit row is written', () => {
    const kept = plainText(section(syncApi, 'Nothing is tracked or stored'));
    for (const phrase of ['no artifact', 'no counter', 'placeholders', 'no audit row']) {
      expect(kept, phrase).toContain(phrase);
    }
    expect(kept).toContain(stringConstant(PLACEHOLDER_SOURCE, 'PLACEHOLDER_SECRET'));
    const errors = plainText(section(syncApi, 'Errors'));
    for (const phrase of ['Retry-After', 'retryAfterSeconds', '429', '413', 'TOO_MANY_OUTPUTS']) {
      expect(errors, phrase).toContain(phrase);
    }
  });
});

describe('WP-913 examples are invented and visibly fake', () => {
  const texts = {
    'webhooks.md': webhooks,
    'sync-api.md': syncApi,
    'verify-webhook.ts': verifierSource,
  };

  it('WP-913 AC4 every URL is an example.com host', () => {
    for (const [file, text] of Object.entries(texts)) {
      for (const match of text.matchAll(/https?:\/\/([^/\s"'`)<>]+)/g)) {
        const host = (match[1] as string).replace(/:\d+$/, '');
        expect(host === 'example.com' || host.endsWith('.example.com'), `${file}: ${host}`).toBe(
          true,
        );
      }
    }
  });

  it('WP-913 AC4 keys and secrets are visibly fake, and no real-shaped secret appears', () => {
    for (const [file, text] of Object.entries(texts)) {
      for (const key of text.matchAll(/spur_\w+/g)) {
        expect(key[0], file).toMatch(/EXAMPLE/);
      }
      expect(text, file).not.toMatch(/(?<![\w-])[A-Za-z0-9_-]{43}(?![\w-])/);
    }
    expect(webhooks).toContain(PAGE_NEW_SECRET);
    expect(webhooks).toContain(PAGE_OLD_SECRET);
  });

  it('WP-913 the published pages name no work package, question or change request id, and are not planned', () => {
    for (const [file, text] of Object.entries(texts)) {
      expect(text, file).not.toMatch(/\b(WP|Q|CR|ADR)-\d+/);
      expect(text, file).not.toMatch(/This page is planned/);
    }
  });

  it('WP-913 ADR-012 Q-1095 the examples hold no X12 or EDIFACT segments', () => {
    for (const [file, text] of Object.entries(texts)) {
      expect(text, file).not.toMatch(/\b(ISA|GS|ST)\*|\b(UNA|UNB|UNH|UNG)\+/);
    }
  });
});
