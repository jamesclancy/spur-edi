import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { SpurError } from './errors.ts';
import { type Stage, stageSchema } from './vocab.ts';

/** The shape of the Clock port this package needs; domain does not depend on ports. */
export interface ClockLike {
  now(): Date;
}

/** Any RFC 9562 UUID. Stored ids are lower case. */
export const idSchema = z.uuid();
export const uuidV7Schema = z.uuid({ version: 'v7' });
export const uuidV5Schema = z.uuid({ version: 'v5' });

/**
 * Fixed namespace for derived artifact ids (REQ-CON-007). Changing it changes
 * every derived id, so it never changes.
 */
export const SPUR_ID_NAMESPACE = '8e31e0c7-f452-4862-90fd-98819c971fcf';

/** UUIDv7 for a stored row, with its timestamp taken from the injected clock (REQ-CON-006). */
export function newId(clock: ClockLike): string {
  const msecs = clock.now().getTime();
  if (!Number.isInteger(msecs) || msecs < 0) {
    throw new SpurError('INTERNAL', 'Clock returned an invalid time');
  }
  return uuidv7({ msecs });
}

/** The canonical string a child id is derived from. */
export function childIdName(parentId: string, stage: Stage, index: number): string {
  return `${parentId.toLowerCase()}|${stage}|${index}`;
}

/**
 * UUIDv5 of parent id, stage and index in the Spur namespace, so a repeated job
 * derives the same child ids (REQ-CON-007, REQ-ENG-004).
 */
export function childId(parentId: string, stage: Stage, index: number): string {
  if (!idSchema.safeParse(parentId).success) {
    throw new SpurError('INTERNAL', 'childId needs a UUID parent id');
  }
  if (!stageSchema.safeParse(stage).success) {
    throw new SpurError('INTERNAL', 'childId needs a known stage', { details: { stage } });
  }
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new SpurError('INTERNAL', 'childId needs a non-negative integer index', {
      details: { index },
    });
  }
  return uuidv5(childIdName(parentId, stage, index), SPUR_ID_NAMESPACE);
}

/** Milliseconds since the epoch encoded in a UUIDv7. */
export function uuidV7Time(id: string): number {
  if (!uuidV7Schema.safeParse(id).success) {
    throw new SpurError('INTERNAL', 'Not a UUIDv7');
  }
  return Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
}
