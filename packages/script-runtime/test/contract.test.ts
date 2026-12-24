import { describeScriptRuntime } from '@spur/ports/contract';
import { createQuickJsRuntime } from '../src/index.ts';
import { WALL_CLOCK_ALLOWANCE_MILLIS } from '../src/sandbox/runtime.ts';
import { compileBundle } from './sandbox-helpers.ts';

// WP-202 AC11: the shared ScriptRuntime suite against the QuickJS runtime.
describeScriptRuntime('quickjs', async () => ({
  runtime: createQuickJsRuntime(),
  compile: compileBundle,
  // QuickJS polls the interrupt handler between opcodes, so on an idle machine a loop is stopped
  // well inside 250 ms. The budget is thread CPU time (Q-288): on a loaded machine a starved loop
  // reaches it later in wall time, and the wall-clock backstop (Q-292, at least cpuMillis plus
  // WALL_CLOCK_ALLOWANCE_MILLIS for the suite's 200 ms budget) bounds the stop instead.
  cpuToleranceMs: WALL_CLOCK_ALLOWANCE_MILLIS + 250,
}));
