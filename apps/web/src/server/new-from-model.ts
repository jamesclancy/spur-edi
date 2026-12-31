import { type Discovery, discover } from '../lib/config/new-from-model';
import {
  ConfigChannelsQuery,
  ConfigMemberPickerQuery,
  ConfigPartnerQuery,
} from '../lib/config-documents';
import { ConfigRoutesQuery } from '../lib/routing-documents';
import { ConfigTranslationRulesQuery } from '../lib/rule-documents';
import { serverQuery } from './graphql';

// Loads what the "new partner from a model" page shows (WP-828): partners to choose a model
// from, and what the flow copies from the chosen one (deliverable 1).

/** One page of partners matching a search, to choose the model from. */
export async function loadModelCandidates(tenant: string, search: string | undefined) {
  const page = await serverQuery(ConfigMemberPickerQuery, { search }, { tenant });
  return page.partners.edges.map((e) => e.node);
}

/** What the flow copies from the model, or null for an unknown or archived partner. */
export async function loadDiscovery(tenant: string, modelId: string): Promise<Discovery | null> {
  const [partner, routes, channels, rules] = await Promise.all([
    serverQuery(ConfigPartnerQuery, { id: modelId }, { tenant }),
    serverQuery(ConfigRoutesQuery, {}, { tenant }),
    serverQuery(ConfigChannelsQuery, {}, { tenant }),
    serverQuery(ConfigTranslationRulesQuery, {}, { tenant }),
  ]);
  const model = partner.partner;
  if (!model || model.archivedAt != null) return null;
  return discover(model, {
    routes: routes.routes,
    channels: channels.channels,
    rules: rules.translationRules,
  });
}
