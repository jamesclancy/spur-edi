import { StatusBadge } from '@spur/ui';
import {
  ackLabel,
  kindLabel,
  type NodePartners,
  partnersFor,
  STAGE_LABEL,
  STATUS_LABEL,
  statusTone,
  type TraceNode,
} from '../../lib/trace';

import { PartnerPair } from './partner-name';

/**
 * The key facts of a node card: kind, stage, status (colour and text), type, partners by name,
 * refs. `partners` replaces the node's own, for the received file (Q-1047).
 */
export function NodeFacts({ node, partners }: { node: TraceNode; partners?: NodePartners }) {
  const ack = ackLabel(node);
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs">
      <dt className="text-fg-muted">Kind</dt>
      <dd>{kindLabel(node)}</dd>
      <dt className="text-fg-muted">Stage</dt>
      <dd>{STAGE_LABEL[node.stage]}</dd>
      <dt className="text-fg-muted">Status</dt>
      <dd>
        <StatusBadge tone={statusTone(node.status)}>{STATUS_LABEL[node.status]}</StatusBadge>
      </dd>
      <dt className="text-fg-muted">Type</dt>
      <dd>{[node.editype, node.messageType].filter(Boolean).join(' ') || '–'}</dd>
      <dt className="text-fg-muted">Partners</dt>
      <dd className="min-w-0">
        <PartnerPair partners={partners ?? partnersFor(node, undefined)} />
      </dd>
      <dt className="text-fg-muted">Business ref</dt>
      <dd>{node.businessRef ?? '–'}</dd>
      <dt className="text-fg-muted">Control ref</dt>
      <dd>{node.controlRef ?? '–'}</dd>
      {ack && (
        <>
          <dt className="text-fg-muted">Ack</dt>
          <dd>{ack}</dd>
        </>
      )}
    </dl>
  );
}
