// The webhook twin of set E (CR-093 sections 2 and 3, WP-837): the runner makes each subscription
// of the manifest through the API before the first step, points it at the scenario's own path on
// the partner simulator's receiver, keeps its secret in memory only, checks every request the
// twin received against that secret (REQ-SEC-017), matches the events of the verified requests
// with `expect.webhooks`, and deletes the subscriptions when the scenario ends, pass or fail.
// Symptoms name the subscription, event types and counts only: never a value of an event, a
// header, a URL or the secret (section 17 reporting rule).
// SPEC-Q-1099: only the AWS indexer derives document events; the local stack posts none yet.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { matches, type Resolve } from './checks.ts';
import {
  PARTNER_IDS,
  WEBHOOK_CREATE,
  WEBHOOK_DELETE,
  WEBHOOK_SECRET,
  WEBHOOK_URL,
} from './documents.ts';
import { type Manifest2, WEBHOOK_EVENTS, type WebhookExpect } from './format2.ts';
import { refuseErrors, userErrors } from './local/api.ts';
import {
  type ArtifactView,
  type Session,
  SetupError,
  type WebhookRequest,
  type WebhookTwin,
} from './target.ts';

export type WebhookSpec = NonNullable<Manifest2['webhooks']>[number];

/** A subscription the runner made. The id and secret are never printed. */
export interface Subscription {
  name: string;
  /** Its position in the manifest's `webhooks`: its path on the twin. */
  index: number;
  id: string;
  /** Set once `rotateWebhookSecret` answered. */
  secret?: string;
}

/** Q-962: receivers reject a timestamp more than 5 minutes from when the request arrived. */
export const REPLAY_WINDOW_SECONDS = 300;

/**
 * True when the request's signature verifies with `secret` (Q-962): one of the `v1=` values of
 * `Spur-Webhook-Signature` is the hex HMAC-SHA256 of `<id>.<timestamp>.<body>`, and the signed
 * timestamp is within 5 minutes of when the twin received the request. Written from Q-962.
 */
export function verifySignature(request: WebhookRequest, secret: string): boolean {
  const id = request.headers['spur-webhook-id'];
  const timestamp = request.headers['spur-webhook-timestamp'];
  const signature = request.headers['spur-webhook-signature'];
  if (id === undefined || timestamp === undefined || signature === undefined) return false;
  if (!/^[0-9]{1,12}$/.test(timestamp)) return false;
  // SPEC-Q-1101: the 5 minutes run from when the twin received the request, not from the check.
  if (Math.abs(request.receivedAt / 1000 - Number(timestamp)) > REPLAY_WINDOW_SECONDS) return false;
  const expected = createHmac('sha256', secret)
    .update(`${id}.${timestamp}.`)
    .update(request.body)
    .digest();
  return signature.split(',').some((part) => {
    const value = part.trim();
    if (!value.startsWith('v1=')) return false;
    const given = Buffer.from(value.slice(3), 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** One GraphQL call as the scenario's admin: data parsed by `schema`, codes only on failure. */
export async function admin<T>(
  session: Session,
  op: string,
  query: string,
  variables: Record<string, unknown>,
  schema: z.ZodType<T>,
): Promise<T> {
  if (session.graphql === undefined) throw new SetupError('the target cannot call the API');
  const answer = await session.graphql('admin', query, variables);
  if (answer.errors.length > 0)
    throw new SetupError(`${op} failed (${[...new Set(answer.errors)].join(', ')})`);
  const parsed = schema.safeParse(answer.data);
  if (!parsed.success) throw new SetupError(`${op} returned an unexpected shape`);
  return parsed.data;
}

const partnersSchema = z.object({
  partners: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
    edges: z.array(z.object({ node: z.object({ id: z.string(), code: z.string() }) })),
  }),
});

/** The tenant's partner ids by code, read page by page. */
async function partnerIds(session: Session): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let after: string | null | undefined = null;
  do {
    const { partners }: z.infer<typeof partnersSchema> = await admin(
      session,
      'HoldoutPartners',
      PARTNER_IDS,
      { after },
      partnersSchema,
    );
    for (const { node } of partners.edges) out.set(node.code, node.id);
    after = partners.pageInfo.hasNextPage ? partners.pageInfo.endCursor : undefined;
  } while (after !== undefined && after !== null);
  return out;
}

/** A mutation payload of which only `errors` is read. */
const payload = (key: string) => z.object({ [key]: z.object({ errors: userErrors }).nullish() });

/**
 * Makes the manifest's subscriptions (CR-093 section 2), each pushed to `made` as soon as it
 * exists, so the caller deletes it also when a later call fails. Errors name the webhook and the
 * operation's codes only.
 */
export async function createSubscriptions(
  session: Session,
  specs: readonly WebhookSpec[],
  made: Subscription[],
): Promise<void> {
  const twin = session.webhooks;
  if (twin === undefined) throw new SetupError('webhooks: the target has no webhook twin');
  const ids = specs.some((s) => s.partnerCodes !== undefined)
    ? await partnerIds(session)
    : new Map<string, string>();
  for (const [index, spec] of specs.entries()) {
    const at = (error: unknown): never => {
      throw new SetupError(
        `webhook ${spec.name}: ${error instanceof SetupError ? error.message : 'unexpected error'}`,
      );
    };
    const partners = (spec.partnerCodes ?? []).map((c) => ids.get(c));
    if (partners.includes(undefined))
      throw new SetupError(`webhook ${spec.name}: a partner code names no partner of the tenant`);
    const created = await admin(
      session,
      'HoldoutWebhookCreate',
      WEBHOOK_CREATE,
      {
        input: {
          name: spec.name,
          events: spec.events.map((e) => e.toUpperCase()),
          ...(spec.partnerCodes === undefined ? {} : { partnerIds: partners }),
          ...(spec.messageTypes === undefined ? {} : { messageTypes: spec.messageTypes }),
        },
      },
      z.object({
        upsertWebhookSubscription: z.object({
          subscription: z.object({ id: z.string() }).nullish(),
          errors: userErrors,
        }),
      }),
    ).catch(at);
    const { subscription, errors } = created.upsertWebhookSubscription;
    try {
      refuseErrors('upsertWebhookSubscription', errors);
    } catch (error) {
      at(error);
    }
    if (subscription == null) return at(new SetupError('HoldoutWebhookCreate returned no id'));
    const sub: Subscription = { name: spec.name, index, id: subscription.id };
    made.push(sub);
    const url = await admin(
      session,
      'HoldoutWebhookUrl',
      WEBHOOK_URL,
      { id: sub.id, url: twin.url(index) },
      payload('setWebhookUrl'),
    ).catch(at);
    try {
      refuseErrors('setWebhookUrl', url.setWebhookUrl?.errors ?? []);
    } catch (error) {
      at(error);
    }
    const rotated = await admin(
      session,
      'HoldoutWebhookSecret',
      WEBHOOK_SECRET,
      { id: sub.id },
      z.object({
        rotateWebhookSecret: z.object({ secret: z.string().min(1).nullish(), errors: userErrors }),
      }),
    ).catch(at);
    try {
      refuseErrors('rotateWebhookSecret', rotated.rotateWebhookSecret.errors);
    } catch (error) {
      at(error);
    }
    const secret = rotated.rotateWebhookSecret.secret;
    if (secret == null) return at(new SetupError('HoldoutWebhookSecret returned no secret'));
    sub.secret = secret;
  }
}

/**
 * Deletes the subscriptions the runner made and forgets what the twin received for the scenario
 * (AC4). Returns the clean-up remains: how many subscriptions are left, counts only.
 */
export async function deleteSubscriptions(
  session: Session,
  made: readonly Subscription[],
): Promise<string[]> {
  let left = 0;
  for (const sub of made) {
    try {
      const { deleteWebhookSubscription } = await admin(
        session,
        'HoldoutWebhookDelete',
        WEBHOOK_DELETE,
        { id: sub.id },
        payload('deleteWebhookSubscription'),
      );
      if ((deleteWebhookSubscription?.errors ?? []).length > 0) left++;
    } catch {
      left++;
    }
  }
  await session.webhooks?.clear().catch(() => {});
  return left === 0 ? [] : [`webhook subscriptions not deleted: ${left}`];
}

/** An event as the runner reads it from a verified request; other fields are not read. */
const eventSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  artifactId: z.string(),
  kind: z.string().optional(),
  direction: z.string().optional(),
  messageType: z.string().optional(),
  businessRef: z.string().optional(),
});
type Event = z.infer<typeof eventSchema>;
const bodySchema = z.looseObject({ events: z.array(eventSchema) });

/** The events of a body, or undefined when it is not a delivery's JSON. */
function eventsOf(body: Uint8Array): Event[] | undefined {
  try {
    const parsed = bodySchema.safeParse(JSON.parse(Buffer.from(body).toString('utf8')));
    return parsed.success ? parsed.data.events : undefined;
  } catch {
    return undefined;
  }
}

/** Event types of a body that are REQ-API-016 types, in order, once each: nothing else is shown. */
function typesOf(events: readonly Event[] | undefined): string[] {
  const types = new Set((events ?? []).map((e) => e.type));
  return WEBHOOK_EVENTS.filter((t) => types.has(t));
}

const describeCount = (count: number | undefined): string =>
  count === undefined ? 'at least 1 match' : `${count} match${count === 1 ? '' : 'es'}`;

/**
 * Reads what the twin received for each subscription. `fatal` holds one symptom per request whose
 * signature does not verify (CR-093 section 3); `unmet` the `expect.webhooks` entries that do not
 * hold over the events of the verified requests, each event counted once (deliveries are at least
 * once). `filename` matches through the artifact the event names; every other field on the event.
 */
export async function webhookSymptoms(
  entries: readonly WebhookExpect[],
  made: readonly Subscription[],
  twin: WebhookTwin,
  artifacts: readonly ArtifactView[],
  resolve: Resolve,
): Promise<{ fatal: string[]; unmet: string[] }> {
  const fatal: string[] = [];
  const events = new Map<string, Map<string, Event>>();
  for (const sub of made) {
    const seen = new Map<string, Event>();
    events.set(sub.name, seen);
    for (const request of await twin.received(sub.index)) {
      const found = eventsOf(request.body);
      if (sub.secret === undefined || !verifySignature(request, sub.secret)) {
        const types = typesOf(found);
        fatal.push(
          `webhook subscription ${sub.name}: a request ${
            types.length === 0 ? '' : `with events ${types.join(', ')} `
          }does not verify`,
        );
        continue;
      }
      for (const event of found ?? []) seen.set(event.id, event);
    }
  }
  const byId = new Map(artifacts.flatMap((a) => (a.id === undefined ? [] : [[a.id, a]])));
  const unmet: string[] = [];
  entries.forEach((entry, i) => {
    const { event: type, ...fields } = entry.match;
    const match = resolve(fields);
    const got = [...(events.get(entry.subscription)?.values() ?? [])].filter((e) => {
      if (e.type !== type) return false;
      const artifact = byId.get(e.artifactId);
      return matches(
        {
          kind: e.kind ?? '',
          direction: e.direction ?? '',
          status: '',
          stage: '',
          ackState: '',
          id: e.artifactId,
          filename: artifact?.filename,
          messageType: e.messageType,
          businessRef: e.businessRef,
        },
        match,
      );
    }).length;
    const want = entry.count;
    if (want === undefined ? got >= 1 : got === want) return;
    unmet.push(
      `expect.webhooks ${i + 1} (subscription ${entry.subscription}, event ${type}): expected ${describeCount(want)}, got ${got}`,
    );
  });
  return { fatal, unmet };
}
