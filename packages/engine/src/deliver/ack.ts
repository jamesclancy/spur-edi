import { DEFAULT_ACK_SLA_MINUTES, type Editype } from '@spur/domain';
import type { Artifact, ArtifactFields, CompiledPartner } from '@spur/ports';

const ACK_EDITYPE: Record<string, Editype> = {
  'x12-997': 'x12',
  'x12-999': 'x12',
  'edifact-contrl': 'edifact',
};

/** Acknowledgements are never acknowledged themselves. */
const ACK_MESSAGE_TYPES = new Set(['997', '999', 'TA1', 'CONTRL']);

/**
 * Whether the partner acknowledges this file (REQ-ACK-004). A partner that answers only on error
 * is not expected to answer, or every accepted file would end up overdue. SPEC-Q-263
 */
export function expectsAck(
  file: Pick<Artifact, 'editype' | 'messageType'>,
  partner: CompiledPartner | undefined,
): boolean {
  const settings = partner?.attributes.acknowledgement;
  return (
    settings?.when === 'always' &&
    ACK_EDITYPE[settings.kind] === file.editype &&
    !ACK_MESSAGE_TYPES.has(file.messageType ?? '')
  );
}

/** Sent time plus the SLA: the partner's, else the tenant default, else 24 hours. 0 is unset. */
export function ackExpectation(
  sentAt: Date,
  partnerMinutes: number | undefined,
  tenantMinutes: number | undefined,
): Pick<ArtifactFields, 'ackState' | 'ackDueAt'> {
  const minutes = partnerMinutes || tenantMinutes || DEFAULT_ACK_SLA_MINUTES;
  return {
    ackState: 'expected',
    ackDueAt: new Date(sentAt.getTime() + minutes * 60_000).toISOString(),
  };
}
