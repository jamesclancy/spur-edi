import type { JobHandler, QueueName } from '@spur/ports';
import { deliverStage } from './deliver/stage.ts';
import { createEnvelopeStep } from './envelope/index.ts';
import { createQueueHandler } from './handler.ts';
import { correlationOf, withCorrelation } from './logging.ts';
import { createProcessStage } from './parse/index.ts';
import { createTranslateStep } from './translate/index.ts';
import type { EngineDeps, StageDefinition } from './types.ts';

/** Every stage of the engine. A stage package adds its definition here and nowhere else. */
export const STAGE_DEFINITIONS: readonly StageDefinition[] = [
  createProcessStage([createTranslateStep(), createEnvelopeStep()]),
  deliverStage,
];

/**
 * One handler per job queue. A queue no stage serves yet is reported once here, and its handler
 * fails every message with a log line, so nothing is lost.
 */
export function createEngineHandlers(
  deps: EngineDeps,
  definitions: readonly StageDefinition[] = STAGE_DEFINITIONS,
): Record<QueueName, JobHandler> {
  // No job yet, so the correlation fields are null.
  const log = withCorrelation(deps.log, correlationOf(undefined));
  const handler = (queue: QueueName): JobHandler => {
    const own = definitions.filter((d) => d.queue === queue);
    if (own.length === 0) log.warn('engine.queue_without_handler', { queue });
    return createQueueHandler(queue, own, deps);
  };
  return {
    ingest: handler('ingest'),
    process: handler('process'),
    flush: handler('flush'),
    deliver: handler('deliver'),
  };
}
