import type { Editype } from '@spur/domain';
import type { Artifact, ArtifactFields, CompiledPartner } from '@spur/ports';

/** Only these standards are acknowledged (CR-032 change 6). */
const ACKNOWLEDGED_EDITYPES = new Set<Editype>(['x12', 'edifact']);

/** Acknowledgements are never acknowledged themselves. */
const ACK_MESSAGE_TYPES = new Set(['997', '999', 'TA1', 'CONTRL']);

/**
 * Whether the partner acknowledges this file (REQ-ACK-004, CR-032): the partner says it answers
 * our files, the file is X12 or EDIFACT, and it is not an acknowledgement. What we send the
 * partner (`attributes.acknowledgement`) plays no part.
 */
export function expectsAck(
  file: Pick<Artifact, 'editype' | 'messageType'>,
  partner: CompiledPartner | undefined,
): boolean {
  return (
    partner?.attributes.acknowledgesOurFiles === true &&
    file.editype !== undefined &&
    ACKNOWLEDGED_EDITYPES.has(file.editype) &&
    !ACK_MESSAGE_TYPES.has(file.messageType ?? '')
  );
}

/**
 * Sent time plus the partner's deadline. The config compiler has already resolved an empty one
 * to the tenant default, then 24 hours, so the snapshot always holds a number.
 */
export function ackExpectation(
  sentAt: Date,
  minutes: number,
): Pick<ArtifactFields, 'ackState' | 'ackDueAt'> {
  return {
    ackState: 'expected',
    ackDueAt: new Date(sentAt.getTime() + minutes * 60_000).toISOString(),
  };
}
