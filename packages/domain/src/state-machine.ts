import { SpurError } from './errors.ts';
import type { Status } from './vocab.ts';

export interface StatusTransition {
  readonly from: Status;
  readonly to: Status;
  readonly trigger: string;
}

/** The section 8 artifact status table, as data (REQ-ENG-001). */
export const STATUS_TRANSITIONS: readonly StatusTransition[] = [
  { from: 'queued', to: 'processing', trigger: 'Stage handler takes the lease' },
  { from: 'processing', to: 'ok', trigger: 'Stage committed; children created' },
  { from: 'processing', to: 'error', trigger: 'Stage failed after its retries' },
  { from: 'processing', to: 'queued', trigger: 'Lease expired (crash recovery)' },
  { from: 'error', to: 'queued', trigger: 'Operator retry' },
  {
    from: 'error',
    to: 'superseded',
    trigger: 'Operator reprocess creates a fresh lineage branch',
  },
  { from: 'ok', to: 'superseded', trigger: 'Operator reprocess creates a fresh lineage branch' },
  { from: 'queued', to: 'discarded', trigger: 'Operator discard' },
  { from: 'error', to: 'discarded', trigger: 'Operator discard' },
  { from: 'processing', to: 'discarded', trigger: 'ctx.skip() during the stage (Q-023)' },
];

/** The table entry for a move, or undefined when the move is not allowed. */
export function findTransition(from: Status, to: Status): StatusTransition | undefined {
  return STATUS_TRANSITIONS.find((t) => t.from === from && t.to === to);
}

export function canTransition(from: Status, to: Status): boolean {
  return findTransition(from, to) !== undefined;
}

/** Returns the transition, or throws SpurError ILLEGAL_TRANSITION. */
export function assertTransition(from: Status, to: Status): StatusTransition {
  const transition = findTransition(from, to);
  if (transition === undefined) {
    throw new SpurError('ILLEGAL_TRANSITION', `Illegal status transition ${from} -> ${to}`, {
      details: { from, to },
    });
  }
  return transition;
}
