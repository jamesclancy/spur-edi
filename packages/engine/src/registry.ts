import type { JobHandler, QueueName } from '@spur/ports';
import { createAckMatchStep } from './acks/match.ts';
import { deliverStage } from './deliver/stage.ts';
import { createEnvelopeStep } from './envelope/index.ts';
import { createFlushStage, type FlushOptions } from './flush/index.ts';
import { createQueueHandler } from './handler.ts';
import { largeDefinitions } from './large.ts';
import { correlationOf, withCorrelation } from './logging.ts';
import { createDocumentStage, createProcessStage } from './parse/index.ts';
import { createTranslateStep } from './translate/index.ts';
import type { EngineDeps, StageDefinition } from './types.ts';

const ackMatch = createAckMatchStep();
const translate = createTranslateStep();
const envelope = createEnvelopeStep();

/** Options of the stages that take any. */
export interface StageOptions {
  /** The flush stage's file cap (NFR-06); default 50 MB. */
  flush?: FlushOptions;
}

/**
 * Every stage of the engine. A stage package adds its definition here and nowhere else. The flush
 * stage gets its options, so a merged file is capped like a received one (WP-715).
 */
export function stageDefinitions(options: StageOptions = {}): readonly StageDefinition[] {
  return [
    createProcessStage([ackMatch, translate, envelope]),
    createDocumentStage('parsed', [translate, envelope]),
    createDocumentStage('translated', [envelope]),
    createFlushStage(options.flush),
    deliverStage,
  ];
}

/** Every stage of the engine with the default options. */
export const STAGE_DEFINITIONS: readonly StageDefinition[] = stageDefinitions();

/**
 * One handler per job queue. A queue no stage serves yet is reported once here, and its handler
 * fails every message with a log line, so nothing is lost. Without `definitions`, the engine's
 * stages with the flush stage capped at `deps.maxFileBytes`, the cap `maxFileBytesFrom(env)` reads
 * for the receive sink (NFR-06, WP-715).
 */
export function createEngineHandlers(
  deps: EngineDeps,
  definitions: readonly StageDefinition[] = engineStagesFor(deps),
): Record<QueueName, JobHandler> {
  // No job yet, so the correlation fields are null.
  const log = withCorrelation(deps.log, correlationOf(undefined));
  const handler = (queue: QueueName): JobHandler => {
    // CR-044: `large` runs the process and deliver stages of files above the Lambda cap.
    const own =
      queue === 'large'
        ? largeDefinitions(definitions)
        : definitions.filter((d) => d.queue === queue);
    if (own.length === 0) log.warn('engine.queue_without_handler', { queue });
    return createQueueHandler(queue, own, deps);
  };
  return {
    ingest: handler('ingest'),
    process: handler('process'),
    flush: handler('flush'),
    deliver: handler('deliver'),
    large: handler('large'),
    // CR-092: no engine stage serves `webhook`; apps/worker gives it its own handler.
    webhook: handler('webhook'),
  };
}

/** The engine's stages with the flush options the deps give. */
function engineStagesFor({ maxFileBytes }: Pick<EngineDeps, 'maxFileBytes'>) {
  return maxFileBytes === undefined
    ? STAGE_DEFINITIONS
    : stageDefinitions({ flush: { maxFileBytes } });
}
