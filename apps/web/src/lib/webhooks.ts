import type { FormUserError } from '@spur/ui';
import type { WebhookEventType, WebhookSubscriptionInput, WebhooksPageQuery } from '../gql/graphql';
import { listOf } from './alert-rules';

// The webhooks screen's form logic (CR-092, REQ-API-016): rows to inputs, form values to an
// input, and the checks the API's subscription schema makes, before anything is sent.

export type WebhookRow = WebhooksPageQuery['webhookSubscriptions'][number];
export type WebhookPartner = WebhooksPageQuery['partners']['edges'][number]['node'];

/** The document events a subscription can ask for, in the order the API lists them. */
export const WEBHOOK_EVENTS: readonly { value: WebhookEventType; label: string }[] = [
  { value: 'RECEIVED', label: 'Received' },
  { value: 'TRANSLATED', label: 'Translated' },
  { value: 'SENT', label: 'Sent' },
  { value: 'ACKNOWLEDGED', label: 'Acknowledged' },
  { value: 'FAILED', label: 'Failed' },
];

/** `WebhookDelivery.outcome` values (section 13). */
export const DELIVERY_OUTCOMES = ['delivered', 'retrying', 'failed', 'refused'] as const;

const EVENT_VALUES: ReadonlySet<string> = new Set(WEBHOOK_EVENTS.map((e) => e.value));

/** The labels of `events`, in the API's order. */
export const eventLabels = (events: readonly WebhookEventType[]) =>
  WEBHOOK_EVENTS.filter((e) => events.includes(e.value))
    .map((e) => e.label)
    .join(', ');

/** The row as `upsertWebhookSubscription` takes it; the URL and secret stay on the server. */
export function toInput(
  row: WebhookRow,
  change: Partial<WebhookSubscriptionInput> = {},
): WebhookSubscriptionInput {
  return {
    id: row.id,
    name: row.name,
    events: [...row.events],
    partnerIds: row.partnerIds ?? null,
    messageTypes: row.messageTypes ?? null,
    includeTest: row.includeTest,
    active: row.active,
    ...change,
  };
}

const orNull = <T>(values: T[]): T[] | null => (values.length === 0 ? null : values);

/** The subscription form's fields as an input; nothing picked means "any". */
export function formInput(data: FormData, id: string | null): WebhookSubscriptionInput {
  const picked = data.getAll('messageTypes').map(String);
  const typed = listOf(String(data.get('otherMessageTypes') ?? '')) ?? [];
  return {
    id,
    name: String(data.get('name') ?? '').trim(),
    events: data
      .getAll('events')
      .map(String)
      .filter((e): e is WebhookEventType => EVENT_VALUES.has(e)),
    partnerIds: orNull(data.getAll('partnerIds').map(String)),
    messageTypes: orNull([...new Set([...picked, ...typed])]),
    includeTest: data.get('includeTest') === 'on',
    active: data.get('active') === 'on',
  };
}

const problem = (field: string, message: string): FormUserError => ({
  field: [field],
  code: 'CONFIG_INVALID',
  message,
});

/** The API's subscription limits (`webhookSubscriptionSchema`) as form errors. */
export function inputErrors(input: WebhookSubscriptionInput): FormUserError[] {
  const errors: FormUserError[] = [];
  if (input.name === '') errors.push(problem('name', 'Enter a name'));
  else if (input.name.length > 100)
    errors.push(problem('name', 'A name has at most 100 characters'));
  if (input.events.length === 0) errors.push(problem('events', 'Choose at least one event'));
  if ((input.partnerIds?.length ?? 0) > 100)
    errors.push(problem('partnerIds', 'Choose at most 100 partners'));
  const types = input.messageTypes ?? [];
  if (types.length > 100) errors.push(problem('messageTypes', 'Choose at most 100 message types'));
  else if (types.some((t) => t.length > 35))
    errors.push(problem('messageTypes', 'A message type has at most 35 characters'));
  return errors;
}

/** API user errors on `input.<field>` as form errors on that field. */
export function serverErrors(errors: readonly FormUserError[]): FormUserError[] {
  return errors.map((e) => {
    const field = e.field?.[0] === 'input' ? e.field[1] : undefined;
    return { ...e, field: field === undefined ? null : [field] };
  });
}

/** The message types of the tenant's grammars, once each, sorted. */
export const messageTypeOptions = (grammars: readonly { messageType: string }[]) =>
  [...new Set(grammars.map((g) => g.messageType))].sort();

/** A subscription's partners by code; an id the list does not know shows as it is. */
export function partnerSummary(
  ids: readonly string[] | null | undefined,
  partners: readonly WebhookPartner[],
): string {
  if (!ids || ids.length === 0) return 'Any partner';
  const codes = new Map(partners.map((p) => [p.id, p.code]));
  return ids.map((id) => codes.get(id) ?? id).join(', ');
}

/**
 * SPEC-Q-1068: `webhookDeliveries` takes no outcome argument, so the outcome filter keeps the
 * rows of the loaded page that match; an empty value keeps every row.
 */
export function deliveriesWithOutcome<T extends { outcome: string }>(
  rows: T[],
  outcome: string | null,
): T[] {
  return outcome ? rows.filter((r) => r.outcome === outcome) : rows;
}

/**
 * The "verify a signature" example (Q-962, REQ-SEC-017), written from the text of Q-962: hex
 * HMAC-SHA256 of `<id>.<timestamp>.<body>`, one `v1=` value per signing secret, and timestamps
 * older than 5 minutes refused.
 */
export const VERIFY_EXAMPLE = `import { createHmac, timingSafeEqual } from 'node:crypto';

/** True when a Spur webhook request is genuine and fresh. body: the raw request body. */
export function verifySpurWebhook(
  headers: Headers,
  body: Buffer,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const id = headers.get('Spur-Webhook-Id');
  const timestamp = headers.get('Spur-Webhook-Timestamp');
  const signature = headers.get('Spur-Webhook-Signature');
  if (!id || !timestamp || !signature || !/^[0-9]+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > 5 * 60) return false;
  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(\`\${id}.\${timestamp}.\`), body]))
    .digest();
  // During a rotation the header carries two values: accept either.
  return signature.split(',').some((part) => {
    const value = part.trim();
    if (!value.startsWith('v1=')) return false;
    const given = Buffer.from(value.slice(3), 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
`;
