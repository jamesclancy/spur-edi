import { childId, type DocumentJob, type JobChunk } from '@spur/domain';
import type { Artifact, NewArtifact } from '@spur/ports';
import { newTraceparent } from '../trace.ts';
import type { StageOutcome } from '../types.ts';

/**
 * Cuts a received file into one child `file` artifact and one process job per chunk (REQ-ENG-008,
 * Q-259). A lease covers one artifact, so each chunk needs its own. The receive stage and the
 * process job of the root both commit this outcome, with the same child ids.
 */
export function fanOutChunks(file: Artifact, chunks: readonly JobChunk[]): StageOutcome {
  const { id, runId, routeId, channelId, editype, blob } = file;
  const artifacts = chunks.map(
    ({ index, offset, length }): NewArtifact => ({
      id: childId(id, 'received', index),
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId,
      ...(routeId === undefined ? {} : { routeId }),
      ...(channelId === undefined ? {} : { channelId }),
      ...(editype === undefined ? {} : { editype }),
      ...(blob === undefined ? {} : { blob: { key: blob.key, offset, length } }),
    }),
  );
  return {
    children: [{ artifacts }],
    jobs: chunks.map((chunk) => ({
      queue: 'process',
      artifactId: childId(id, 'received', chunk.index),
      stage: 'received',
      chunk,
    })),
  };
}

/** The chunk a chunk artifact stands for; undefined for any other artifact. */
export function chunkOf({ id, kind, stage, parentIds, blob }: Artifact): JobChunk | undefined {
  const [fileId] = parentIds;
  if (kind !== 'file' || stage !== 'received' || fileId === undefined) return undefined;
  if (blob?.offset === undefined || blob.length === undefined) return undefined;
  const { offset, length } = blob;
  // Every earlier chunk has at least one byte, so the index is never above the offset.
  for (let index = 0; index <= offset; index++) {
    if (childId(fileId, 'received', index) === id) return { index, offset, length };
  }
  return undefined;
}

/**
 * The process job of a chunk artifact, rebuilt from the artifact alone for a sweep or a retry.
 * Undefined for an artifact that is not a chunk; its job has no `chunk`.
 */
export function chunkJobFor(
  artifact: Artifact,
  traceparent: string = newTraceparent(),
): DocumentJob | undefined {
  const chunk = chunkOf(artifact);
  if (chunk === undefined) return undefined;
  const { tenantId, id, runId } = artifact;
  return { tenantId, artifactId: id, stage: 'received', attempt: 0, runId, traceparent, chunk };
}
