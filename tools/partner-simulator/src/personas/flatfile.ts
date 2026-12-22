import { z } from 'zod';
import type { FlatfileConfig } from '../config.ts';
import { collectResponses, type SimContext, scenario } from '../context.ts';
import { csvOrder, type GeneratedDocument } from '../documents.ts';
import { SeededRandom } from '../random.ts';
import type { ScenarioResult, Symptom } from '../report.ts';
import type { CheckResult } from './retailco.ts';

/** The CSV order FlatFile Inc sends as document `index` of a run with `seed`. */
export const flatfileDocument = (
  p: FlatfileConfig,
  seed: string,
  index: number,
): GeneratedDocument =>
  csvOrder(new SeededRandom(seed).fork(`flatfile/order-${index}`), p.identity, p.sends.header);

const acceptedSchema = z.looseObject({ artifactId: z.string().min(1) });

export type PostOutcome = { artifactId: string } | { mismatch: Symptom };

/** Posts one CSV order to http-in; `202` with an artifact id is the only success (AC4). */
export async function postOrder(
  p: FlatfileConfig,
  ctx: Pick<SimContext, 'httpIn' | 'fetch'>,
  doc: GeneratedDocument,
): Promise<PostOutcome> {
  if (ctx.httpIn === undefined) return { mismatch: 'http-in unreachable' };
  const url = new URL(ctx.httpIn.url);
  url.searchParams.set('filename', doc.name);
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'text/csv',
        'idempotency-key': `${p.identity.id}-${doc.ref}`,
        ...(ctx.httpIn.apiKey ? { 'x-spur-api-key': ctx.httpIn.apiKey } : {}),
      },
      body: doc.text,
    });
  } catch {
    return { mismatch: 'http-in unreachable' };
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (response.status !== 202) return { mismatch: 'http-in did not accept the order' };
  const parsed = acceptedSchema.safeParse(body);
  return parsed.success
    ? { artifactId: parsed.data.artifactId }
    : { mismatch: 'http-in reply has no artifact id' };
}

/**
 * FlatFile's webhook checker (AC4): each JSON confirmation names an order sent in its
 * `confirmationKey` field; one that names no order sent is unmatched.
 */
export function checkConfirmations(
  key: string,
  sentOrders: readonly string[],
  bodies: readonly Buffer[],
): CheckResult {
  const mismatches: Symptom[] = [];
  const confirmed = new Set<string>();
  for (const body of bodies) {
    let json: unknown;
    try {
      json = JSON.parse(body.toString('utf8'));
    } catch {
      mismatches.push('confirmation is not JSON');
      continue;
    }
    const value =
      typeof json === 'object' && json !== null
        ? (json as Record<string, unknown>)[key]
        : undefined;
    if (typeof value === 'string' && sentOrders.includes(value)) confirmed.add(value);
    else mismatches.push('unmatched confirmation');
  }
  for (const order of sentOrders)
    if (!confirmed.has(order)) mismatches.push('missing confirmation');
  return { received: confirmed.size, mismatches };
}

/** FlatFile Inc: CSV orders to http-in, then JSON confirmations on its webhook. */
export async function runFlatfile(p: FlatfileConfig, ctx: SimContext): Promise<ScenarioResult[]> {
  const finish = scenario(ctx.clock, 'csv-order-confirmation');
  const since = ctx.clock.now();
  const sent: string[] = [];
  for (let i = 0; i < p.documents; i += 1) {
    const doc = flatfileDocument(p, ctx.seed, i);
    const outcome = await postOrder(p, ctx, doc);
    if ('mismatch' in outcome) {
      return [
        finish({ sent: sent.length, expected: 0, received: 0, mismatches: [outcome.mismatch] }),
      ];
    }
    sent.push(doc.ref);
  }
  const result = await collectResponses(ctx.clock, p.timing, async () =>
    checkConfirmations(
      p.confirmationKey,
      sent,
      ctx.webhooks.since(p.channel.webhookPath, since).map((d) => d.body),
    ),
  );
  return [finish({ sent: sent.length, expected: sent.length, ...result })];
}
