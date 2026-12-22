import { describeScriptRuntime } from '@spur/ports/contract';
import { createQuickJsRuntime } from '../src/index.ts';
import { compileBundle } from './sandbox-helpers.ts';

// WP-202 AC11: the shared ScriptRuntime suite against the QuickJS runtime.
describeScriptRuntime('quickjs', async () => ({
  runtime: createQuickJsRuntime(),
  compile: compileBundle,
  // QuickJS polls the interrupt handler between opcodes; a loop is stopped well inside this.
  cpuToleranceMs: 250,
}));
