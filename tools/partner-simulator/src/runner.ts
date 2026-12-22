import type { PersonaConfig } from './config.ts';
import type { SimContext } from './context.ts';
import { runBigbox } from './personas/bigbox.ts';
import { runChaos } from './personas/chaos.ts';
import { runFlatfile } from './personas/flatfile.ts';
import { runRetailco } from './personas/retailco.ts';
import type { PersonaReport, RunReport, ScenarioResult } from './report.ts';

/** The class and code of a thrown value, never its message (which may quote a payload). */
function describeError(error: unknown): { errorClass: string; code?: string } {
  if (!(error instanceof Error)) return { errorClass: typeof error };
  const code = (error as { code?: unknown }).code;
  return {
    errorClass: error.constructor.name,
    ...(typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? { code } : {}),
  };
}

/**
 * Runs one persona; a persona that throws is reported, never thrown (AC9: symptom only), and
 * logged by error class and code.
 */
export async function runPersona(p: PersonaConfig, ctx: SimContext): Promise<PersonaReport> {
  const start = ctx.clock.now();
  let scenarios: ScenarioResult[];
  try {
    switch (p.persona) {
      case 'retailco':
        scenarios = await runRetailco(p, ctx);
        break;
      case 'bigbox':
        scenarios = await runBigbox(p, ctx);
        break;
      case 'flatfile':
        scenarios = await runFlatfile(p, ctx);
        break;
      case 'chaos':
        scenarios = await runChaos(p, ctx);
        break;
    }
  } catch (error) {
    ctx.log({
      level: 'error',
      msg: 'persona failed to run',
      persona: p.persona,
      ...describeError(error),
    });
    scenarios = [
      {
        scenario: 'run',
        sent: 0,
        expected: 0,
        received: 0,
        mismatches: ['persona failed to run'],
        durationMs: ctx.clock.now() - start,
      },
    ];
  }
  return { persona: p.persona, scenarios };
}

/** Runs the personas one after another and builds the run report. */
export async function runPersonas(
  personas: readonly PersonaConfig[],
  ctx: SimContext,
): Promise<RunReport> {
  const start = ctx.clock.now();
  const reports: PersonaReport[] = [];
  for (const p of personas) reports.push(await runPersona(p, ctx));
  return {
    seed: ctx.seed,
    startedAt: new Date(start).toISOString(),
    durationMs: ctx.clock.now() - start,
    ok: reports.every((r) => r.scenarios.every((s) => s.mismatches.length === 0)),
    personas: reports,
  };
}
