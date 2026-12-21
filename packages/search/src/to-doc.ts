import type { Artifact, ArtifactError, ArtifactIndexDoc } from '@spur/ports';

/**
 * Every field an index document carries: the artifact item without its payload references
 * (`blob`, `tree`) and lease (section 7). The `satisfies` clause and the type test keep this
 * list equal to the keys of `ArtifactIndexDoc`.
 */
export const INDEX_DOC_FIELDS = [
  'tenantId',
  'id',
  'kind',
  'direction',
  'stage',
  'status',
  'editype',
  'messageType',
  'fromPartnerId',
  'toPartnerId',
  'businessRef',
  'controlRef',
  'test',
  'filename',
  'runId',
  'routeId',
  'channelId',
  'parentIds',
  'mappingVersionId',
  'attempt',
  'error',
  'ackState',
  'ackDueAt',
  'version',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof ArtifactIndexDoc)[];

export type IndexDocField = (typeof INDEX_DOC_FIELDS)[number];

const ERROR_FIELDS = [
  'code',
  'message',
  'tenantCode',
  'details',
] as const satisfies readonly (keyof ArtifactError)[];

/**
 * Maps a tracking artifact item to its index document. Only the listed fields are copied, so
 * payload references, the lease and any field a later item version adds never reach the index.
 * `version` is kept: the index writes with it as the external version.
 */
export function toIndexDoc(item: Artifact): ArtifactIndexDoc {
  const source = item as unknown as Record<string, unknown>;
  const doc: Record<string, unknown> = {};
  for (const field of INDEX_DOC_FIELDS) {
    const value = source[field];
    if (value === undefined) continue;
    if (field === 'error') {
      const error = value as Record<string, unknown>;
      const copy: Record<string, unknown> = {};
      for (const f of ERROR_FIELDS) if (error[f] !== undefined) copy[f] = error[f];
      doc.error = copy;
    } else if (field === 'parentIds') {
      doc.parentIds = [...(value as string[])];
    } else {
      doc[field] = value;
    }
  }
  return doc as unknown as ArtifactIndexDoc;
}
