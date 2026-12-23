import type {
  ArtifactFields,
  CompiledConfig,
  CompiledOutboundLeg,
  CompiledRoute,
} from '@spur/ports';

type Filtered = Pick<ArtifactFields, 'editype' | 'messageType' | 'toPartnerId' | 'test'>;

/**
 * The first outbound leg by `seq` whose filters all match (section 8 stage 4). A filter that is not
 * set matches every document. A test filter of false takes production documents only (Q-027).
 */
export function selectOutboundLeg(
  route: Pick<CompiledRoute, 'outbound'>,
  doc: Filtered,
  config: Pick<CompiledConfig, 'partnerGroups'>,
): CompiledOutboundLeg | undefined {
  const { toPartnerId } = doc;
  const inGroup = (groupId: string): boolean =>
    toPartnerId !== undefined &&
    config.partnerGroups.some((g) => g.id === groupId && g.partnerIds.includes(toPartnerId));
  return [...route.outbound]
    .sort((a, b) => a.seq - b.seq)
    .find(
      (leg) =>
        (leg.editype === undefined || leg.editype === doc.editype) &&
        (leg.messageType === undefined || leg.messageType === doc.messageType) &&
        (leg.toPartnerId === undefined || leg.toPartnerId === toPartnerId) &&
        (leg.toGroupId === undefined || inGroup(leg.toGroupId)) &&
        (leg.testIndicator === undefined || leg.testIndicator === (doc.test ?? false)),
    );
}
