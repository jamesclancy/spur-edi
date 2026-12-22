import type { RetailcoConfig } from '../config.ts';
import { collectResponses, type SimContext, scenario } from '../context.ts';
import { type GeneratedEdifact, ordersD96a } from '../documents.ts';
import { CONTRL_REJECTED, edifactShapeProblems, sniffEdifact } from '../edifact.ts';
import { SeededRandom } from '../random.ts';
import type { RemoteFolder } from '../remote.ts';
import type { ScenarioResult, Symptom } from '../report.ts';

/** The ORDERS interchange RetailCo sends as document `index` of a run with `seed`. */
export const retailcoDocument = (
  p: RetailcoConfig,
  seed: string,
  index: number,
): GeneratedEdifact =>
  ordersD96a(new SeededRandom(seed).fork(`retailco/orders-${index}`), p.identity, p.spur);

export interface CheckResult {
  received: number;
  mismatches: Symptom[];
}

/**
 * RetailCo's checker (AC2), by envelope sniff only: a CONTRL whose UCI names each interchange
 * sent, and one INVOIC per interchange, all addressed to RetailCo.
 */
export function checkRetailcoReturns(
  p: RetailcoConfig,
  sentRefs: readonly string[],
  files: readonly string[],
): CheckResult {
  const mismatches: Symptom[] = [];
  const acknowledged = new Set<string>();
  let invoices = 0;
  for (const text of files) {
    const env = sniffEdifact(text);
    if (env === undefined || edifactShapeProblems(text).length > 0) {
      mismatches.push('malformed interchange');
      continue;
    }
    if (env.recipient !== p.identity.id) mismatches.push('wrong recipient');
    for (const type of env.messageTypes) {
      if (type === 'INVOIC' && p.expects.includes('INVOIC')) invoices += 1;
      else if (type !== 'CONTRL' || !p.expects.includes('CONTRL'))
        mismatches.push('unexpected document');
    }
    for (const ack of env.acknowledgements) {
      if (!sentRefs.includes(ack.ref)) mismatches.push('unexpected document');
      else if (ack.action === CONTRL_REJECTED) mismatches.push('CONTRL rejects the interchange');
      else acknowledged.add(ack.ref);
    }
  }
  if (p.expects.includes('CONTRL')) {
    for (const ref of sentRefs) if (!acknowledged.has(ref)) mismatches.push('missing CONTRL');
  }
  if (p.expects.includes('INVOIC')) {
    for (let i = invoices; i < sentRefs.length; i += 1) mismatches.push('missing INVOIC');
  }
  return { received: acknowledged.size + Math.min(invoices, sentRefs.length), mismatches };
}

/** Files that appeared in `dir` since the `before` listing. */
export async function readNew(
  folder: RemoteFolder,
  dir: string,
  before: ReadonlySet<string>,
): Promise<string[]> {
  const names = (await folder.list(dir)).filter((n) => !before.has(n));
  return Promise.all(names.map(async (n) => (await folder.get(dir, n)).toString('latin1')));
}

/** RetailCo: ORDERS D96A over SFTP, then INVOIC and CONTRL back in its return folder. */
export async function runRetailco(p: RetailcoConfig, ctx: SimContext): Promise<ScenarioResult[]> {
  const finish = scenario(ctx.clock, 'orders-invoic-contrl');
  const expectedPer = p.expects.length;
  let folder: RemoteFolder;
  try {
    folder = await ctx.openSftp(ctx.sftp);
  } catch {
    return [finish({ sent: 0, expected: 0, received: 0, mismatches: ['sftp upload failed'] })];
  }
  try {
    const before = new Set(await folder.list(p.channel.returnDir));
    const sent: string[] = [];
    for (let i = 0; i < p.documents; i += 1) {
      const doc = retailcoDocument(p, ctx.seed, i);
      try {
        await folder.put(p.channel.uploadDir, doc.name, Buffer.from(doc.text, 'latin1'));
        sent.push(doc.ref);
      } catch {
        return [
          finish({
            sent: sent.length,
            expected: 0,
            received: 0,
            mismatches: ['sftp upload failed'],
          }),
        ];
      }
    }
    const result = await collectResponses(ctx.clock, p.timing, async () =>
      checkRetailcoReturns(p, sent, await readNew(folder, p.channel.returnDir, before)),
    );
    return [finish({ sent: sent.length, expected: sent.length * expectedPer, ...result })];
  } finally {
    await folder.close();
  }
}
