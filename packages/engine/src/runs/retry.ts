import { type DocumentJob, type ErrorCode, SpurError, type Stage } from '@spur/domain';
import type { Artifact, QueueName } from '@spur/ports';
import { RETRIED_EVENT_CODE } from '../commit.ts';
import { chunkJobFor } from '../receive/index.ts';
import { newTraceparent } from '../trace.ts';
import { type BulkRun, bulkRun } from './bulk.ts';
import { actorInput, idInput, parseArgument, type RunContext } from './deps.ts';

/**
 * Requeues each `error` artifact at its failed stage, with the current configuration (section 8
 * "Retry"). The artifact moves to the retry's run; an event keeps the id of the old one (CR-031).
 */
export async function retryArtifacts(
  context: RunContext,
  tenantId: string,
  ids: readonly string[],
  actor: string,
): Promise<BulkRun> {
  const tenant = parseArgument(idInput, tenantId, 'tenant id');
  const by = parseArgument(actorInput, actor, 'actor');
  const { tracking, clock } = context.deps.adapters;
  return bulkRun(context, tenant, 'retry', ids, async (artifact, run) => {
    const { id, status, error, version } = artifact;
    if (status !== 'error') {
      throw new SpurError('ILLEGAL_TRANSITION', 'Only an artifact in error can be retried', {
        details: { from: status, to: 'queued' },
      });
    }
    const { queue, stage } = restartOf(artifact);
    const queued = await tracking.transitionStatus(tenant, id, {
      from: 'error',
      to: 'queued',
      expectVersion: version,
      stage,
      runId: run.id,
    });
    const traceparent = newTraceparent();
    const job: DocumentJob = chunkJobFor(queued, traceparent) ?? {
      tenantId: tenant,
      artifactId: id,
      stage,
      attempt: 0,
      runId: run.id,
      traceparent,
    };
    return {
      queue,
      job,
      prepare: () =>
        tracking.appendEvents(tenant, id, [
          {
            at: clock.now().toISOString(),
            level: 'info',
            code: RETRIED_EVENT_CODE,
            message: 'Retried by an operator',
            data: { previousRunId: artifact.runId, actor: by },
          },
        ]),
      // Back to `error`, so that the operator can retry it again.
      undo: async () => {
        const leased = await tracking.takeLease(tenant, id, { stage }, 1);
        if (leased === null) return;
        await tracking.completeStage(tenant, id, {
          status: 'error',
          expectVersion: leased.version,
          stage: artifact.stage,
          ...(error === undefined ? {} : { error }),
        });
      },
    };
  });
}

/**
 * Codes of a document that failed at parse, where a repeated control number is checked too. A mapping
 * can fail with some of them.
 */
const PARSE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'PARSE_SYNTAX',
  'PARSE_STRUCTURE',
  'FIELD_INVALID',
  'ENVELOPE_INVALID',
  'DUPLICATE_CONTROL_NUMBER',
]);

/** The stage and queue an artifact failed at. */
function restartOf(artifact: Artifact): { queue: QueueName; stage: Stage } {
  const { kind, direction, stage, error, tree, mappingVersionId } = artifact;
  if (kind === 'file') {
    if (direction === 'in' && stage === 'received') return { queue: 'process', stage };
    if (direction === 'out' && stage === 'enveloped') return { queue: 'deliver', stage };
    // WP-714: a merge batch's file that failed at its flush (an override hook error, Q-748;
    // SERIALIZE_INVALID or FILE_TOO_LARGE, Q-282 point 5). Its batch stays `flushing`, so the
    // flush runs again over the same members, with the current configuration and hook, and takes
    // its numbers as one range owned by the merged file (CR-040), so a retry uses none twice.
    if (direction === 'out' && stage === 'translated') return { queue: 'flush', stage };
  } else if (stage === 'received' || (stage === 'translated' && tree !== undefined)) {
    return { queue: 'process', stage };
  } else if (stage === 'parsed') {
    // SPEC-Q-279: its tree is not complete, so translate must not get it.
    const unparsed =
      mappingVersionId === undefined &&
      (tree === undefined || (error !== undefined && PARSE_CODES.has(error.code)));
    return { queue: 'process', stage: unparsed ? 'received' : 'parsed' };
  }
  throw new SpurError('CONFIG_INVALID', 'No stage can be retried for this artifact', {
    details: { kind, direction, stage },
  });
}
