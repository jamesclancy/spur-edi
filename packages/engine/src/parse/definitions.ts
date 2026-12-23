import type { StageDefinition } from '../types.ts';
import { runDocument } from './restart.ts';
import { type ProcessStep, runProcess } from './stage.ts';

/**
 * The process job (section 8): parse a received file, or one chunk of it, then hand each document
 * to `steps`. Without steps the documents stay `queued` at stage `parsed`. A single document at
 * `received` is one that failed to parse and is retried.
 */
export function createProcessStage(steps: readonly ProcessStep[] = []): StageDefinition {
  return {
    queue: 'process',
    stage: 'received',
    run: (context) =>
      context.artifact.kind === 'document'
        ? runDocument(context, steps)
        : runProcess(context, steps),
  };
}

/**
 * The process job of one retried document: at `parsed` an inbound one, for translate and the steps
 * after it; at `translated` an outbound one, for envelope alone.
 */
export function createDocumentStage(
  stage: 'parsed' | 'translated',
  steps: readonly ProcessStep[],
): StageDefinition {
  return { queue: 'process', stage, run: (context) => runDocument(context, steps) };
}
