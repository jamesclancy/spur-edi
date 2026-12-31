// The `sync` step of set E (CR-093 section 4, WP-837): one call of `POST /sync/{tenant}/validate`
// or `.../translate` (REQ-API-015) as a member of the scenario's tenant, its answer compared with
// the step's expectations by the format 1 compare rules. Symptoms name the step, the endpoint,
// statuses and codes only: never an issue message, an output or the body sent (section 17).
import { z } from 'zod';
import type { GrammarBook } from './compare/grammars.ts';
import { compareFiles } from './compare/index.ts';
import type { Step } from './format2.ts';
import { type Session, SetupError } from './target.ts';

type SyncStep = Extract<Step, { do: 'sync' }>;

export interface SyncEnv {
  session: Session;
  file(rel: string): Promise<Uint8Array>;
  grammars?: GrammarBook | undefined;
}

/** A code as the API gives it; anything else is not shown. */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const shown = (code: unknown): string =>
  typeof code === 'string' && CODE.test(code) ? code : '(other)';

const answerSchema = z.looseObject({
  issues: z.array(z.looseObject({ code: z.unknown() })).default([]),
  outputs: z
    .array(
      z.looseObject({ encoding: z.enum(['utf8', 'base64']).default('utf8'), body: z.string() }),
    )
    .default([]),
});

const list = (codes: readonly string[]): string => (codes.length === 0 ? 'none' : codes.join(', '));

/** Runs one `sync` step; the symptom, or undefined when the answer meets the step. */
export async function syncStep(env: SyncEnv, step: SyncStep): Promise<string | undefined> {
  const { session } = env;
  if (session.sync === undefined) return 'sync calls are not available on this target';
  const endpoint = step.endpoint;
  const query: Record<string, string> =
    endpoint === 'validate' ? { grammar: step.grammar ?? '' } : { route: step.route ?? '' };
  let answer: Awaited<ReturnType<NonNullable<Session['sync']>>>;
  try {
    answer = await session.sync(step.as ?? 'developer', endpoint, query, await env.file(step.file));
  } catch (error) {
    const why = error instanceof SetupError ? error.message : 'unexpected error';
    return `calling ${endpoint} failed: ${why}`;
  }
  const want = step.expectStatus ?? 200;
  if (answer.status !== want) {
    const code = (answer.body as { code?: unknown } | null | undefined)?.code;
    const named = code === undefined ? '' : ` (${shown(code)})`;
    return `${endpoint} answered ${answer.status}${named}, expected ${want}`;
  }
  if (answer.status !== 200 || step.expect === undefined) return undefined;
  const parsed = answerSchema.safeParse(answer.body);
  if (!parsed.success) return `${endpoint} answered with an unexpected body`;
  const { issues, outputs } = parsed.data;
  if (step.expect.issues !== undefined) {
    // SPEC-Q-1100: the issue codes as a multiset, order aside.
    const got = issues.map((i) => shown(i.code)).sort();
    const expected = step.expect.issues.map((i) => i.code).sort();
    if (got.join('\n') !== expected.join('\n')) {
      return `${endpoint} issue codes ${list(got)}, expected ${list(expected)}`;
    }
  }
  const expectedOutputs = step.expect.outputs;
  if (expectedOutputs === undefined) return undefined;
  if (outputs.length !== expectedOutputs.length) {
    const n = outputs.length;
    return `${endpoint} returned ${n} output${n === 1 ? '' : 's'}, expected ${expectedOutputs.length}`;
  }
  // As `expect.outbound`: each expected file takes one output that compares equal.
  const produced = outputs.map((o) => Buffer.from(o.body, o.encoding));
  const taken = new Set<number>();
  for (const [i, entry] of expectedOutputs.entries()) {
    const expected = await env.file(entry.file);
    let reason = 'not found';
    const hit = produced.findIndex((bytes, j) => {
      if (taken.has(j)) return false;
      const result = compareFiles(bytes, expected, entry.compare, {
        ...(env.grammars === undefined ? {} : { grammars: env.grammars }),
      });
      if (!result.equal && reason === 'not found') reason = result.reason;
      return result.equal;
    });
    if (hit < 0) return `${endpoint} output for expected file ${i + 1} ${reason}`;
    taken.add(hit);
  }
  return undefined;
}
