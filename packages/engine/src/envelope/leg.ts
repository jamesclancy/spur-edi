import type { HookReference } from '@spur/domain';
import type {
  ArtifactFields,
  CompiledConfig,
  CompiledOutboundLeg,
  CompiledRoute,
} from '@spur/ports';

type Filtered = Pick<ArtifactFields, 'editype' | 'messageType' | 'toPartnerId' | 'test'>;

/**
 * The outbound legs whose filters all match, by `seq` (section 8 stage 4). A filter that is not set
 * matches every document. A test filter of false takes production documents only (Q-027).
 */
export function matchingOutboundLegs(
  route: Pick<CompiledRoute, 'outbound'>,
  doc: Filtered,
  config: Pick<CompiledConfig, 'partnerGroups'>,
): CompiledOutboundLeg[] {
  const { toPartnerId } = doc;
  const inGroup = (groupId: string): boolean =>
    toPartnerId !== undefined &&
    config.partnerGroups.some((g) => g.id === groupId && g.partnerIds.includes(toPartnerId));
  return [...route.outbound]
    .sort((a, b) => a.seq - b.seq)
    .filter(
      (leg) =>
        (leg.editype === undefined || leg.editype === doc.editype) &&
        (leg.messageType === undefined || leg.messageType === doc.messageType) &&
        (leg.toPartnerId === undefined || leg.toPartnerId === toPartnerId) &&
        (leg.toGroupId === undefined || inGroup(leg.toGroupId)) &&
        (leg.testIndicator === undefined || leg.testIndicator === (doc.test ?? false)),
    );
}

/** The first outbound leg by `seq` whose filters all match, without filter hooks. */
export function selectOutboundLeg(
  route: Pick<CompiledRoute, 'outbound'>,
  doc: Filtered,
  config: Pick<CompiledConfig, 'partnerGroups'>,
): CompiledOutboundLeg | undefined {
  return matchingOutboundLegs(route, doc, config)[0];
}

/**
 * The filter hook of the route's leg with this `seq` (CR-030 decision 4). SPEC-Q-386: it lives in
 * `route.settings.outboundLegFilters`, keyed by the leg's `seq`.
 */
export function legFilterHook(
  route: Pick<CompiledRoute, 'settings'>,
  seq: number,
): HookReference | undefined {
  return route.settings.outboundLegFilters?.find((f) => f.seq === seq)?.hook;
}

/**
 * The first leg by `seq` whose filters match and whose filter hook, if the route names one for its
 * `seq`, accepts the document (CR-030 decision 1). Hooks run only for legs whose other filters
 * matched, in `seq` order, up to the leg chosen. An error of `accepts` is thrown as it is: the
 * document never falls through to the next leg on an error.
 */
export async function chooseOutboundLeg(
  route: Pick<CompiledRoute, 'outbound' | 'settings'>,
  doc: Filtered,
  config: Pick<CompiledConfig, 'partnerGroups'>,
  accepts: (hook: HookReference, leg: CompiledOutboundLeg) => Promise<boolean>,
): Promise<CompiledOutboundLeg | undefined> {
  for (const leg of matchingOutboundLegs(route, doc, config)) {
    const hook = legFilterHook(route, leg.seq);
    if (hook === undefined || (await accepts(hook, leg))) return leg;
  }
  return undefined;
}
