import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DELIVERY_OUTCOMES,
  deliveriesWithOutcome,
  formInput,
  inputErrors,
  messageTypeOptions,
  partnerSummary,
  serverErrors,
  toInput,
  VERIFY_EXAMPLE,
  type WebhookRow,
} from '../src/lib/webhooks';

// WP-814 deliverable 1: the webhooks screen's form logic (CR-092, REQ-API-016).

const ROW: WebhookRow = {
  id: '0b6f8d2c-0000-4000-8000-000000000001',
  name: 'ERP',
  events: ['SENT', 'ACKNOWLEDGED'],
  partnerIds: ['p1'],
  messageTypes: null,
  includeTest: false,
  active: true,
  urlSet: true,
  rotationEndsAt: null,
};

const form = (entries: [string, string][]) => {
  const data = new FormData();
  for (const [k, v] of entries) data.append(k, v);
  return data;
};

describe('WP-814 webhooks form logic', () => {
  it('REQ-API-016 WP-814 a row becomes an input with only the settings fields', () => {
    expect(toInput(ROW)).toEqual({
      id: ROW.id,
      name: 'ERP',
      events: ['SENT', 'ACKNOWLEDGED'],
      partnerIds: ['p1'],
      messageTypes: null,
      includeTest: false,
      active: true,
    });
    expect(toInput(ROW, { active: false }).active).toBe(false);
  });

  it('REQ-API-016 WP-814 the form gives events, partners and message types (picked and typed)', () => {
    const input = formInput(
      form([
        ['name', '  ERP  '],
        ['events', 'SENT'],
        ['events', 'FAILED'],
        ['partnerIds', 'p1'],
        ['partnerIds', 'p2'],
        ['messageTypes', 'ORDERS'],
        ['otherMessageTypes', 'INVOIC, ORDERS\n850'],
        ['includeTest', 'on'],
        ['active', 'on'],
      ]),
      ROW.id,
    );
    expect(input).toEqual({
      id: ROW.id,
      name: 'ERP',
      events: ['SENT', 'FAILED'],
      partnerIds: ['p1', 'p2'],
      messageTypes: ['ORDERS', 'INVOIC', '850'],
      includeTest: true,
      active: true,
    });
  });

  it('REQ-API-016 WP-814 nothing picked means any partner and any message type; a new one has no id', () => {
    const input = formInput(
      form([
        ['name', 'All'],
        ['events', 'RECEIVED'],
      ]),
      null,
    );
    expect(input).toEqual({
      id: null,
      name: 'All',
      events: ['RECEIVED'],
      partnerIds: null,
      messageTypes: null,
      includeTest: false,
      active: false,
    });
  });

  it('REQ-CON-003 WP-814 a name, an event and short message types are needed before sending', () => {
    const input = formInput(form([['otherMessageTypes', 'X'.repeat(36)]]), null);
    expect(inputErrors(input).map((e) => [e.field?.[0], e.message])).toEqual([
      ['name', 'Enter a name'],
      ['events', 'Choose at least one event'],
      ['messageTypes', 'A message type has at most 35 characters'],
    ]);
    expect(inputErrors(toInput(ROW))).toEqual([]);
    expect(inputErrors({ ...toInput(ROW), name: 'N'.repeat(101) })[0]?.message).toBe(
      'A name has at most 100 characters',
    );
  });

  it('REQ-API-004 WP-814 API errors on input fields show on the form field', () => {
    expect(
      serverErrors([
        { field: ['input', 'name'], code: 'CONFIG_INVALID', message: 'Taken' },
        { field: ['input', 'messageTypes', '1'], code: 'CONFIG_INVALID', message: 'Too long' },
        { field: null, code: 'CONFIG_INVALID', message: 'At most 20 subscriptions' },
      ]),
    ).toEqual([
      { field: ['name'], code: 'CONFIG_INVALID', message: 'Taken' },
      { field: ['messageTypes'], code: 'CONFIG_INVALID', message: 'Too long' },
      { field: null, code: 'CONFIG_INVALID', message: 'At most 20 subscriptions' },
    ]);
  });

  it('REQ-API-016 WP-814 message type choices come from the grammars, once each, sorted', () => {
    expect(
      messageTypeOptions([
        { messageType: 'ORDERS' },
        { messageType: '850' },
        { messageType: 'ORDERS' },
      ]),
    ).toEqual(['850', 'ORDERS']);
  });

  it('REQ-API-016 WP-814 partners show by code, unknown ids as they are, none as any partner', () => {
    const partners = [{ id: 'p1', code: 'ACME', name: 'Acme Corp' }];
    expect(partnerSummary(['p1', 'p9'], partners)).toBe('ACME, p9');
    expect(partnerSummary(null, partners)).toBe('Any partner');
  });

  it('REQ-API-016 WP-814 the outcome filter keeps rows of that outcome only', () => {
    expect(DELIVERY_OUTCOMES).toEqual(['delivered', 'retrying', 'failed', 'refused']);
    const rows = [
      { id: 'd1', outcome: 'delivered' },
      { id: 'd2', outcome: 'failed' },
    ];
    expect(deliveriesWithOutcome(rows, 'failed').map((r) => r.id)).toEqual(['d2']);
    expect(deliveriesWithOutcome(rows, null)).toBe(rows);
    expect(deliveriesWithOutcome(rows, '')).toBe(rows);
  });
});

type Verify = (headers: Headers, body: Buffer, secret: string, nowSeconds?: number) => boolean;

/** The help panel's example as a module, run as a receiver would run it. */
async function loadExample(): Promise<Verify> {
  const dir = mkdtempSync(join(tmpdir(), 'wp814-verify-'));
  try {
    const file = join(dir, 'verify.mjs');
    writeFileSync(file, stripTypeScriptTypes(VERIFY_EXAMPLE));
    const mod = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
      verifySpurWebhook: Verify;
    };
    return mod.verifySpurWebhook;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('WP-814 deliverable 4 verify a signature help', () => {
  // Signed here from the text of Q-962 alone: v1=<hex HMAC-SHA256 of "<id>.<timestamp>.<body>">.
  const sign = (secret: string, id: string, ts: number, body: string) =>
    `v1=${createHmac('sha256', secret).update(`${id}.${ts}.${body}`).digest('hex')}`;
  const NOW = 1_798_000_000;
  const BODY = '{"version":1,"events":[]}';
  const headers = (signature: string, ts = NOW) =>
    new Headers({
      'Spur-Webhook-Id': 'dlv-1',
      'Spur-Webhook-Timestamp': String(ts),
      'Spur-Webhook-Signature': signature,
    });

  it('REQ-SEC-017 WP-814 the example accepts a genuine request and either signature in a rotation', async () => {
    const verify = await loadExample();
    expect(verify(headers(sign('new', 'dlv-1', NOW, BODY)), Buffer.from(BODY), 'new', NOW)).toBe(
      true,
    );
    const both = `${sign('new', 'dlv-1', NOW, BODY)}, ${sign('old', 'dlv-1', NOW, BODY)}`;
    expect(verify(headers(both), Buffer.from(BODY), 'old', NOW)).toBe(true);
  });

  it('REQ-SEC-017 WP-814 the example refuses a changed body, a wrong secret and an old timestamp', async () => {
    const verify = await loadExample();
    const good = sign('s', 'dlv-1', NOW, BODY);
    expect(verify(headers(good), Buffer.from(`${BODY} `), 's', NOW)).toBe(false);
    expect(verify(headers(good), Buffer.from(BODY), 'other', NOW)).toBe(false);
    const old = NOW - 301;
    expect(verify(headers(sign('s', 'dlv-1', old, BODY), old), Buffer.from(BODY), 's', NOW)).toBe(
      false,
    );
    expect(verify(new Headers(), Buffer.from(BODY), 's', NOW)).toBe(false);
  });
});
