import { graphql } from '../gql';
import type {
  ArtifactFilter,
  PartnerGoLiveQuery as GoLiveData,
  PartnerGoLiveQueryVariables,
} from '../gql/graphql';
import { listHref, RANGES } from './artifact-filter';
import { configItemHref } from './config-paths';

// WP-829, REQ-WEB-013: a partner's read-only go-live checklist, computed in the console from
// existing queries only (Q-968: no new API). The API leaves archived routes, channels and rules out
// of its lists (REQ-API-012), and a leg whose channel is archived or inactive is dropped before
// any item is computed, so such config never counts as configured here.

/** Routes with the legs and channels the checklist reads, the partner's rules and test traffic. */
export const PartnerGoLiveQuery = graphql(`
  query PartnerGoLive(
    $partnerId: ID!
    $inboundOk: ArtifactFilter!
    $inboundAny: ArtifactFilter!
    $outboundSent: ArtifactFilter!
  ) {
    routes {
      id
      code
      active
      inbound {
        channel {
          id
          code
          name
          active
          archivedAt
          lastSuccessAt
        }
        fixedFromPartner {
          id
        }
      }
      outbound {
        channel {
          id
          code
          name
          active
          archivedAt
          lastSuccessAt
        }
        toPartner {
          id
        }
        toGroup {
          id
        }
        testIndicator
      }
    }
    translationRules(filter: { partnerId: $partnerId, active: true }) {
      id
      fromPartner {
        id
      }
      fromGroup {
        id
      }
    }
    inboundOk: artifacts(filter: $inboundOk, first: 1) {
      edges {
        node {
          id
        }
      }
    }
    inboundAny: artifacts(filter: $inboundAny, first: 1) {
      edges {
        node {
          id
        }
      }
    }
    outboundSent: artifacts(filter: $outboundSent, first: 1) {
      edges {
        node {
          id
        }
      }
    }
  }
`);

const DAY = 24 * 3_600_000;
/** SPEC-Q-1091: a channel's last success counts as recent for 7 days. */
export const RECENT_SUCCESS_MS = 7 * DAY;
/** SPEC-Q-1091: test documents are looked for over the whole 400-day retention (REQ-BLOB-003). */
export const TEST_WINDOW = '400d' as const;

/** The variables of {@link PartnerGoLiveQuery} for a partner at `now`. */
export function goLiveVariables(partnerId: string, now: Date): PartnerGoLiveQueryVariables {
  const window = {
    from: new Date(now.getTime() - RANGES[TEST_WINDOW].ms).toISOString(),
    to: now.toISOString(),
  };
  const base: ArtifactFilter = { ...window, partnerId, test: true };
  return {
    partnerId,
    // Parsed and translated without error: the inbound document ends `OK` (section 8 stage 3).
    inboundOk: { ...base, kind: 'DOCUMENT', direction: 'IN', status: ['OK'] },
    inboundAny: { ...base, kind: 'DOCUMENT', direction: 'IN' },
    outboundSent: { ...base, kind: 'FILE', direction: 'OUT', stage: ['SENT'], status: ['OK'] },
  };
}

export type ChecklistState = 'done' | 'missing' | 'notApplicable';
export type ChecklistKey = 'channels' | 'inboundTranslated' | 'testExchanged' | 'testIndicatorOff';

export interface ChecklistChannel {
  code: string;
  name: string;
  href: string;
  recent: boolean;
}

export interface ChecklistItem {
  key: ChecklistKey;
  label: string;
  state: ChecklistState;
  /** What the state means for this partner, in a sentence. */
  detail: string;
  /** The screen that fixes the item (or shows it done). */
  href: string;
  linkLabel: string;
  /** The `channels` item only: each channel that serves the partner. */
  channels?: ChecklistChannel[];
}

type Route = GoLiveData['routes'][number];
type Channel = Route['inbound'][number]['channel'];

export interface GoLiveInput {
  tenant: string;
  partner: { id: string; groups: readonly { id: string }[] };
  data: GoLiveData;
  now: Date;
}

/**
 * The four checklist items (WP-829 deliverable 1). SPEC-Q-1090: the partner's routes are the
 * active routes with a leg naming it (an inbound leg fixed to it as sender, an outbound leg to it
 * or to one of its groups). On those routes, its legs are the ones naming it plus the legs naming
 * no partner (auto-detected senders, outbound legs for every partner); their active channels are
 * its channels, and their directions are the directions its routes use.
 */
export function goLiveChecklist({ tenant, partner, data, now }: GoLiveInput): ChecklistItem[] {
  const groups = new Set(partner.groups.map((g) => g.id));
  const toPartner = (leg: Route['outbound'][number]) =>
    leg.toPartner?.id === partner.id || (leg.toGroup != null && groups.has(leg.toGroup.id));
  const anyPartner = (leg: Route['outbound'][number]) =>
    leg.toPartner == null && leg.toGroup == null;
  // REQ-API-012, SPEC-Q-1090: a leg on an archived or inactive channel cannot carry documents, so
  // it is dropped before any item is computed; its direction is then not one the routes use.
  const live = (r: Route) => ({
    route: r,
    inbound: r.inbound.filter((l) => usable(l.channel)),
    outbound: r.outbound.filter((l) => usable(l.channel)),
  });
  const named = (r: ReturnType<typeof live>) =>
    r.inbound.some((l) => l.fixedFromPartner?.id === partner.id) || r.outbound.some(toPartner);
  const routes = data.routes
    .filter((r) => r.active)
    .map(live)
    .filter(named);
  const inbound = routes.flatMap(({ route, inbound: legs }) =>
    legs
      .filter((l) => l.fixedFromPartner == null || l.fixedFromPartner.id === partner.id)
      .map((leg) => ({ route, channel: leg.channel })),
  );
  const outbound = routes.flatMap(({ route, outbound: legs }) =>
    legs
      .filter((l) => toPartner(l) || anyPartner(l))
      .map((leg) => ({ route, channel: leg.channel, testIndicator: leg.testIndicator === true })),
  );

  const routesHref = `/t/${encodeURIComponent(tenant)}/config/routes`;
  const routeHref = (r: Route) => configItemHref(tenant, 'route', r.id);
  const testDocs = (screen: string) =>
    listHref(encodeURIComponent(tenant), screen, {
      partnerId: partner.id,
      test: 'true',
      range: TEST_WINDOW,
    });
  const has = (c: GoLiveData['inboundOk']) => c.edges.length > 0;

  return [
    channelsItem(tenant, [...inbound, ...outbound], now, routesHref),
    inboundItem(tenant, data, inbound.length > 0, partner.id, testDocs),
    exchangedItem(
      inbound[0]?.route,
      outbound[0]?.route,
      has(data.inboundAny),
      has(data.outboundSent),
      routesHref,
      routeHref,
      testDocs,
    ),
    indicatorItem(outbound, routesHref, routeHref),
  ];
}

/** REQ-API-012: an archived or inactive channel is not configured, even on a leg that names it. */
function usable(channel: Channel): boolean {
  return channel.active && channel.archivedAt == null;
}

function channelsItem(
  tenant: string,
  legs: { channel: Channel }[],
  now: Date,
  routesHref: string,
): ChecklistItem {
  const base = { key: 'channels' as const, label: 'Channels connected' };
  const byId = new Map<string, Channel>();
  for (const { channel } of legs) byId.set(channel.id, channel);
  const channels = [...byId.values()].map((c) => ({
    code: c.code,
    name: c.name,
    href: configItemHref(tenant, 'channel', c.id),
    recent:
      c.lastSuccessAt != null && now.getTime() - Date.parse(c.lastSuccessAt) <= RECENT_SUCCESS_MS,
  }));
  if (channels.length === 0) {
    return {
      ...base,
      state: 'missing',
      detail: 'No active channel serves this partner yet.',
      href: routesHref,
      linkLabel: 'Open routes',
    };
  }
  const stale = channels.filter((c) => !c.recent);
  const first = stale[0];
  if (first === undefined) {
    return {
      ...base,
      state: 'done',
      detail: 'Every channel serving this partner succeeded in the last 7 days.',
      href: `/t/${encodeURIComponent(tenant)}/config/channels`,
      linkLabel: 'Open channels',
      channels,
    };
  }
  return {
    ...base,
    state: 'missing',
    detail: `${stale.length} of ${channels.length} channels have no success in the last 7 days.`,
    href: first.href,
    linkLabel: `Open channel ${first.code}`,
    channels,
  };
}

function inboundItem(
  tenant: string,
  data: GoLiveData,
  usesInbound: boolean,
  partnerId: string,
  testDocs: (screen: string) => string,
): ChecklistItem {
  const base = { key: 'inboundTranslated' as const, label: 'Inbound test document translated' };
  if (!usesInbound) {
    return {
      ...base,
      state: 'notApplicable',
      detail: 'No route receives documents from this partner.',
      href: testDocs('documents'),
      linkLabel: 'Open test documents',
    };
  }
  if (data.inboundOk.edges.length > 0) {
    return {
      ...base,
      state: 'done',
      detail: 'A test document from this partner was parsed and translated without error.',
      href: testDocs('documents'),
      linkLabel: 'Open test documents',
    };
  }
  if (data.inboundAny.edges.length > 0) {
    return {
      ...base,
      state: 'missing',
      detail: 'Test documents from this partner arrived, but none was translated without error.',
      href: testDocs('errors'),
      linkLabel: 'Open test errors',
    };
  }
  // The partner's own sender rule, where it has one: the translation the test document will use.
  const rule = data.translationRules.find((r) => r.fromPartner?.id === partnerId);
  return {
    ...base,
    state: 'missing',
    detail: 'No test document from this partner has been parsed and translated yet.',
    href: rule
      ? configItemHref(tenant, 'rule', rule.id)
      : `/t/${encodeURIComponent(tenant)}/config/translations`,
    linkLabel: rule ? 'Open its translation rule' : 'Open translations',
  };
}

function exchangedItem(
  inboundRoute: Route | undefined,
  outboundRoute: Route | undefined,
  inboundSeen: boolean,
  outboundSeen: boolean,
  routesHref: string,
  routeHref: (r: Route) => string,
  testDocs: (screen: string) => string,
): ChecklistItem {
  const base = { key: 'testExchanged' as const, label: 'Test documents exchanged' };
  const used = [
    ...(inboundRoute ? [{ name: 'inbound', route: inboundRoute, seen: inboundSeen }] : []),
    ...(outboundRoute ? [{ name: 'outbound', route: outboundRoute, seen: outboundSeen }] : []),
  ];
  if (used.length === 0) {
    return {
      ...base,
      state: 'missing',
      detail: 'No active route serves this partner yet.',
      href: routesHref,
      linkLabel: 'Open routes',
    };
  }
  const missing = used.filter((d) => !d.seen);
  const first = missing[0];
  if (first === undefined) {
    return {
      ...base,
      state: 'done',
      detail: `A test document went each way its routes use (${used.map((d) => d.name).join(' and ')}).`,
      href: testDocs('documents'),
      linkLabel: 'Open test documents',
    };
  }
  return {
    ...base,
    state: 'missing',
    detail: `No ${missing.map((d) => d.name).join(' or ')} test document yet.`,
    href: routeHref(first.route),
    linkLabel: `Open route ${first.route.code}`,
  };
}

function indicatorItem(
  outbound: { route: Route; testIndicator: boolean }[],
  routesHref: string,
  routeHref: (r: Route) => string,
): ChecklistItem {
  const base = { key: 'testIndicatorOff' as const, label: 'Test indicator off' };
  if (outbound.length === 0) {
    return {
      ...base,
      state: 'notApplicable',
      detail: 'No route sends documents to this partner.',
      href: routesHref,
      linkLabel: 'Open routes',
    };
  }
  const flagged = outbound.find((l) => l.testIndicator);
  if (flagged === undefined) {
    return {
      ...base,
      state: 'done',
      detail: 'No outbound leg to this partner sends with the test indicator.',
      href: routesHref,
      linkLabel: 'Open routes',
    };
  }
  return {
    ...base,
    state: 'missing',
    detail: 'An outbound leg to this partner still sends with the test indicator.',
    href: routeHref(flagged.route),
    linkLabel: `Open route ${flagged.route.code}`,
  };
}
