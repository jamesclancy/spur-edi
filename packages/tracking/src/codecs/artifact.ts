import {
  ackStateSchema,
  artifactKindSchema,
  directionSchema,
  ERROR_CODES,
  type ErrorCode,
  editypeSchema,
  stageSchema,
  statusSchema,
} from '@spur/domain';
import type { Artifact, ArtifactError, ChildLink, NewArtifact } from '@spur/ports';
import { z } from 'zod';
import type { Item } from '../item-table.ts';
import { indexKeys, keys } from '../keys.ts';
import {
  blobRefSchema,
  compact,
  decodeWith,
  idSchema,
  intSchema,
  isoSchema,
  jsonAttribute,
  textSchema,
} from './common.ts';
import { assertInline, assertItemSize } from './size.ts';
import { type Retention, ttlAfterDays } from './ttl.ts';

const errorCodeSchema = z.enum(ERROR_CODES as [ErrorCode, ...ErrorCode[]]);

export const artifactErrorSchema = z.object({
  code: errorCodeSchema,
  message: z.string(),
  tenantCode: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const fieldsShape = {
  editype: editypeSchema.optional(),
  messageType: textSchema.optional(),
  fromPartnerId: textSchema.optional(),
  toPartnerId: textSchema.optional(),
  businessRef: z.string().optional(),
  controlRef: textSchema.optional(),
  test: z.boolean().optional(),
  filename: textSchema.optional(),
  blob: blobRefSchema.optional(),
  tree: blobRefSchema.optional(),
  routeId: textSchema.optional(),
  channelId: textSchema.optional(),
  mappingVersionId: textSchema.optional(),
  ackState: ackStateSchema.optional(),
  ackDueAt: isoSchema.optional(),
};

export const artifactFieldsSchema = z.object(fieldsShape);

/** Port input: a new artifact (createArtifact, writeChildren). */
export const newArtifactSchema = z.object({
  ...fieldsShape,
  id: idSchema,
  kind: artifactKindSchema,
  direction: directionSchema,
  stage: stageSchema,
  runId: idSchema,
  status: statusSchema.optional(),
  counted: z.boolean().optional(),
});

/** Port input: the children of several parents (writeChildGroups). */
export const childGroupsSchema = z.array(
  z.object({ parentId: idSchema, children: z.array(newArtifactSchema) }),
);

/** Port input: a stage outcome (completeStage). */
export const stageResultSchema = z.object({
  status: z.enum(['ok', 'error', 'discarded']),
  expectVersion: z.number().int().nonnegative(),
  stage: stageSchema.optional(),
  error: artifactErrorSchema.optional(),
  fields: artifactFieldsSchema.optional(),
});

/** Port input: a guarded status change (transitionStatus). */
export const statusChangeSchema = z.object({
  from: statusSchema,
  to: statusSchema,
  expectVersion: z.number().int().nonnegative().optional(),
  stage: stageSchema.optional(),
  runId: idSchema.optional(),
});

/**
 * Port input: an acknowledgement-state change (updateAckState, CR-034). `to` takes any state here so
 * that a move to `none` or `expected` is ILLEGAL_TRANSITION rather than an input error.
 */
export const ackStateChangeSchema = z
  .object({
    from: z.array(ackStateSchema).min(1),
    to: ackStateSchema,
    expectVersion: z.number().int().nonnegative().optional(),
    error: artifactErrorSchema.optional(),
  })
  .refine((change) => change.error === undefined || change.to === 'rejected', {
    message: 'Only a move to rejected carries an error',
    path: ['error'],
  });

const artifactItemSchema = z.object({
  ...fieldsShape,
  tenantId: idSchema,
  id: idSchema,
  kind: artifactKindSchema,
  direction: directionSchema,
  stage: stageSchema,
  status: statusSchema,
  test: z.boolean(),
  runId: idSchema,
  parentIds: z.array(idSchema),
  attempt: intSchema,
  leaseUntil: isoSchema.optional(),
  error: artifactErrorSchema.optional(),
  ackState: ackStateSchema,
  version: intSchema,
  createdAt: isoSchema,
  updatedAt: isoSchema,
});

/** A full artifact from a new-artifact input, at version 1. */
export function buildArtifact(
  tenantId: string,
  input: NewArtifact,
  now: string,
  parentIds: string[] = [],
): Artifact {
  const { status, counted: _counted, ...rest } = input;
  return {
    ...rest,
    tenantId,
    status: status ?? 'queued',
    test: input.test ?? false,
    ackState: input.ackState ?? 'none',
    parentIds,
    attempt: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function errorAttribute(error: ArtifactError | undefined): Item | undefined {
  if (error === undefined) return undefined;
  assertInline('error.details', error.details);
  return jsonAttribute(error, 'error') as Item;
}

/**
 * Whether an artifact carries the GSI5 keys (CR-035): every `queued` item, except a merge batch's
 * file waiting at `translated` for its flush, which has no job by design and must never be sent one
 * early. Q-294 (decided): only that file is left out, a `counted: false` artifact at `translated`;
 * the merged interchange file at `enveloped`, also `counted: false`, carries the keys like any other.
 */
export function isQueuedListed(
  artifact: Pick<Artifact, 'status' | 'stage'>,
  counted: boolean,
): boolean {
  return artifact.status === 'queued' && (counted || artifact.stage !== 'translated');
}

/**
 * Whether an artifact carries the `MERGEQ#` keys in GSI5 instead (CR-036): a merge batch's file
 * waiting for its flush, `queued`, `counted: false`, at `translated` (Q-294). An artifact carries at
 * most one GSI5 key pair, so it is listed by `listStaleQueued` or by `listStaleMergeFiles`, never
 * both.
 */
export function isMergeFileListed(
  artifact: Pick<Artifact, 'status' | 'stage'>,
  counted: boolean,
): boolean {
  return artifact.status === 'queued' && !counted && artifact.stage === 'translated';
}

/**
 * Artifact item with its sparse index keys: GSI1 for outbound artifacts with a partner and a
 * control reference, GSI2 while `ackState = expected`, GSI3 while `processing` under a lease, GSI5
 * while `queued` (`QUEUED#`, see `isQueuedListed`; or `MERGEQ#` for a merge batch's waiting file,
 * see `isMergeFileListed`), keyed on this write's `updatedAt`.
 * The item always carries `tenantId`, which the system sweeps over GSI2, GSI3 and GSI5 need.
 * `counted` is stored only when false and is not part of `Artifact` (CR-031); read it with
 * `isCounted`.
 */
export function encodeArtifact(artifact: Artifact, retention: Retention, counted = true): Item {
  assertInline('tree', artifact.tree);
  const a = artifact;
  const gsi1 =
    a.direction === 'out' && a.controlRef !== undefined && a.toPartnerId !== undefined
      ? indexKeys.gsi1(a.tenantId, a.toPartnerId, a.controlRef, a.createdAt)
      : undefined;
  const gsi2 =
    a.ackState === 'expected' && a.ackDueAt !== undefined
      ? indexKeys.gsi2(a.id, a.ackDueAt)
      : undefined;
  const gsi3 =
    a.status === 'processing' && a.leaseUntil !== undefined
      ? indexKeys.gsi3(a.id, a.leaseUntil)
      : undefined;
  const gsi5 = isQueuedListed(a, counted)
    ? indexKeys.gsi5(a.id, a.updatedAt)
    : isMergeFileListed(a, counted)
      ? indexKeys.gsi5Merge(a.id, a.updatedAt)
      : undefined;
  return assertItemSize(
    compact({
      ...keys.artifact(a.tenantId, a.id),
      type: 'artifact',
      tenantId: a.tenantId,
      id: a.id,
      kind: a.kind,
      direction: a.direction,
      stage: a.stage,
      status: a.status,
      editype: a.editype,
      messageType: a.messageType,
      fromPartnerId: a.fromPartnerId,
      toPartnerId: a.toPartnerId,
      businessRef: a.businessRef,
      controlRef: a.controlRef,
      test: a.test,
      filename: a.filename,
      blob: a.blob === undefined ? undefined : (jsonAttribute(a.blob, 'blob') as Item),
      tree: a.tree === undefined ? undefined : (jsonAttribute(a.tree, 'tree') as Item),
      runId: a.runId,
      routeId: a.routeId,
      channelId: a.channelId,
      parentIds: [...a.parentIds],
      mappingVersionId: a.mappingVersionId,
      attempt: a.attempt,
      leaseUntil: a.leaseUntil,
      error: errorAttribute(a.error),
      counted: counted ? undefined : false,
      ackState: a.ackState,
      ackDueAt: a.ackDueAt,
      version: a.version,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      ...gsi1,
      ...gsi2,
      ...gsi3,
      ...gsi5,
      ttl: ttlAfterDays(a.createdAt, retention.metadataDays),
    }),
  );
}

export function decodeArtifact(item: Item): Artifact {
  return decodeWith(artifactItemSchema, item, 'artifact') as Artifact;
}

/** Whether a stored artifact item takes part in its run's counts (CR-031). */
export function isCounted(item: Item): boolean {
  return item.counted !== false;
}

const childLinkItemSchema = z.object({
  parentId: idSchema,
  childId: idSchema,
  kind: artifactKindSchema,
  stage: stageSchema,
  status: statusSchema,
});

/** Child link item; it expires with its parent (same retention, counted from `now`). */
export function encodeChildLink(
  tenantId: string,
  link: ChildLink,
  now: string,
  retention: Retention,
): Item {
  return assertItemSize({
    ...keys.childLink(tenantId, link.parentId, link.childId),
    type: 'childLink',
    tenantId,
    parentId: link.parentId,
    childId: link.childId,
    kind: link.kind,
    stage: link.stage,
    status: link.status,
    ttl: ttlAfterDays(now, retention.metadataDays),
  });
}

export function decodeChildLink(item: Item): ChildLink {
  return decodeWith(childLinkItemSchema, item, 'childLink');
}
