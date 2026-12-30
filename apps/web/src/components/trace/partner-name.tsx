import type { NodePartners } from '../../lib/trace';

interface PartnerRef {
  id: string;
  code: string;
  name: string;
}

/**
 * A partner's name on one line, cut with an ellipsis when long (WP-843). The code stays available:
 * in the title for pointer users and in visually hidden text for screen readers.
 */
export function PartnerName({ partner }: { partner: PartnerRef | null | undefined }) {
  if (!partner) return <span>–</span>;
  return (
    <span
      data-testid="partner-name"
      title={`${partner.name} (${partner.code})`}
      className="inline-block min-w-0 max-w-full truncate align-bottom"
    >
      {partner.name}
      <span className="sr-only"> (code {partner.code})</span>
    </span>
  );
}

/**
 * "From → To" by name. When both names are long the row wraps before the arrow, so the arrow
 * stays with the receiver and neither name hides it. A derived pair (Q-1047) says where it came
 * from.
 */
export function PartnerPair({ partners }: { partners: NodePartners }) {
  if (partners.kind === 'several') return <>Several partners</>;
  if (partners.kind === 'none') return <>– → –</>;
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1">
      <PartnerName partner={partners.from} />{' '}
      <span className="flex min-w-0 max-w-full items-baseline gap-x-1">
        <span className="shrink-0">→</span> <PartnerName partner={partners.to} />
      </span>
      {partners.kind === 'derived' && (
        <>
          {' '}
          <span className="text-fg-muted">(from its documents)</span>
        </>
      )}
    </span>
  );
}
