import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BigboxConfig } from '../config.ts';
import { collectResponses, type SimContext, scenario } from '../context.ts';
import { type GeneratedX12, x12PurchaseOrder } from '../documents.ts';
import { SeededRandom } from '../random.ts';
import { localFolder } from '../remote.ts';
import type { ScenarioResult, Symptom } from '../report.ts';
import { sniffX12, x12ShapeProblems } from '../x12.ts';
import type { CheckResult } from './retailco.ts';

/** The 850 interchange BigBox sends as document `index` of a run with `seed`. */
export const bigboxDocument = (p: BigboxConfig, seed: string, index: number): GeneratedX12 =>
  x12PurchaseOrder(new SeededRandom(seed).fork(`bigbox/850-${index}`), p.identity, p.spur);

export interface SentX12 {
  control: string;
  groupControl: string;
  setControl: string;
}

const MISSING: Readonly<Record<string, Symptom>> = {
  '855': 'missing 855',
  '856': 'missing 856',
  '810': 'missing 810',
  '997': 'missing 997',
};

/**
 * BigBox's checker (AC3), by ST01 and control numbers: every returned interchange has matching
 * ISA/IEA, GS/GE and ST/SE control numbers; a 997 AK1 names each group sent; and each expected
 * document type arrives once per interchange sent.
 */
export function checkBigboxReturns(
  p: BigboxConfig,
  sent: readonly SentX12[],
  files: readonly string[],
): CheckResult {
  const mismatches: Symptom[] = [];
  const acknowledged = new Set<string>();
  const counts = new Map<string, number>();
  for (const text of files) {
    const env = sniffX12(text);
    const problems = env === undefined ? ['unreadable'] : x12ShapeProblems(text);
    if (env === undefined || problems.length > 0) {
      mismatches.push(
        problems.some((m) => m.includes('control number'))
          ? 'control number mismatch in envelope'
          : 'malformed interchange',
      );
      continue;
    }
    if (env.receiver !== p.identity.id) mismatches.push('wrong recipient');
    for (const set of env.groups.flatMap((g) => g.sets)) {
      if ((p.expects as readonly string[]).includes(set.type) && set.type !== '997') {
        counts.set(set.type, (counts.get(set.type) ?? 0) + 1);
      } else if (set.type !== '997' || !p.expects.includes('997')) {
        mismatches.push('unexpected document');
      }
    }
    for (const ack of env.acknowledgements) {
      const match = sent.find((s) => Number(s.groupControl) === Number(ack.groupControl));
      if (match === undefined) mismatches.push('997 references a wrong group control number');
      else if (ack.status === 'R') mismatches.push('997 rejects the group');
      else acknowledged.add(match.groupControl);
    }
  }
  for (const type of p.expects) {
    if (type === '997') {
      for (const s of sent) if (!acknowledged.has(s.groupControl)) mismatches.push('missing 997');
      continue;
    }
    for (let i = counts.get(type) ?? 0; i < sent.length; i += 1)
      mismatches.push(MISSING[type] as Symptom);
  }
  const received =
    acknowledged.size + [...counts.values()].reduce((n, c) => n + Math.min(c, sent.length), 0);
  return { received, mismatches };
}

const MANIFEST = 'manifest.json';

/** Transfer folders under `<stubRoot>/outbox/<connectorId>/`. */
async function transfers(outbox: string): Promise<string[]> {
  try {
    return (await readdir(outbox, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
}

/** The documents in transfer folders that are not in `before`. */
export async function readOutbox(outbox: string, before: ReadonlySet<string>): Promise<string[]> {
  const texts: string[] = [];
  for (const transfer of (await transfers(outbox)).filter((t) => !before.has(t)).sort()) {
    const dir = join(outbox, transfer);
    for (const name of (await readdir(dir)).filter((n) => n !== MANIFEST).sort()) {
      texts.push((await readFile(join(dir, name))).toString('latin1'));
    }
  }
  return texts;
}

/** BigBox: X12 850 into the AS2 stub inbox, then 855, 856, 810 and 997 from the stub outbox. */
export async function runBigbox(p: BigboxConfig, ctx: SimContext): Promise<ScenarioResult[]> {
  const finish = scenario(ctx.clock, 'po-855-856-810-997');
  const outbox = join(ctx.as2StubRoot, 'outbox', p.channel.outboxConnectorId);
  const inbox = localFolder(ctx.as2StubRoot);
  const before = new Set(await transfers(outbox));
  const sent: SentX12[] = [];
  for (let i = 0; i < p.documents; i += 1) {
    const doc = bigboxDocument(p, ctx.seed, i);
    try {
      await inbox.put(
        join('inbox', p.channel.inboxChannelId),
        doc.name,
        Buffer.from(doc.text, 'latin1'),
      );
    } catch {
      return [
        finish({
          sent: sent.length,
          expected: 0,
          received: 0,
          mismatches: ['as2 stub drop failed'],
        }),
      ];
    }
    sent.push({ control: doc.ref, groupControl: doc.groupControl, setControl: doc.setControl });
  }
  const result = await collectResponses(ctx.clock, p.timing, async () =>
    checkBigboxReturns(p, sent, await readOutbox(outbox, before)),
  );
  return [finish({ sent: sent.length, expected: sent.length * p.expects.length, ...result })];
}
