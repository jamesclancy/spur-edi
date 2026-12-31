// Archive and restore in the console config screens (WP-823, REQ-WEB-014, REQ-API-012, CR-087):
// the "Show archived" URL filter, the where-used list and the picker filter.
import type { ConfigKind } from '../gql/graphql';
import { type ConfigItemKind, configItemHref } from './config-paths';

/** The URL search parameter of the "Show archived" filter (REQ-WEB-005). */
export const ARCHIVED_PARAM = 'archived';

type Params = URLSearchParams | Record<string, string | string[] | undefined>;

/** True when the URL asks for archived items too (`?archived=1`). */
export function showArchived(params: Params): boolean {
  const raw =
    params instanceof URLSearchParams ? params.get(ARCHIVED_PARAM) : params[ARCHIVED_PARAM];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === '1' || value === 'true';
}

/**
 * The search params with the filter turned on or off. The cursor is dropped, since the list it
 * paged through changes.
 */
export function withShowArchived(params: URLSearchParams, on: boolean): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete('after');
  if (on) next.set(ARCHIVED_PARAM, '1');
  else next.delete(ARCHIVED_PARAM);
  return next;
}

/** Items not archived: what pickers and the command palette offer (REQ-API-012). */
export function notArchived<T extends { archivedAt?: string | null }>(rows: readonly T[]): T[] {
  return rows.filter((r) => r.archivedAt == null);
}

/** One `ConfigUsage`: an item that refers to the one being archived. */
export interface Usage {
  kind: ConfigKind;
  id: string;
  code?: string | null;
  name?: string | null;
  archived: boolean;
}

/** Usages that refuse an archive: active referrers. Archived referrers never block (CR-087). */
export function blockingUsages(usages: readonly Usage[]): Usage[] {
  return usages.filter((u) => !u.archived);
}

export const CONFIG_KIND_LABEL: Record<ConfigKind, string> = {
  CHANNEL: 'Channel',
  ROUTE: 'Route',
  TRANSLATION_RULE: 'Translation rule',
  PARTNER: 'Partner',
  PARTNER_GROUP: 'Partner group',
  ENVELOPE_PROFILE: 'Envelope profile',
  GRAMMAR: 'Grammar',
  MAPPING: 'Mapping',
  CODE_LIST: 'Code list',
};

const ITEM_KIND: Partial<Record<ConfigKind, ConfigItemKind>> = {
  CHANNEL: 'channel',
  ROUTE: 'route',
  TRANSLATION_RULE: 'rule',
  PARTNER: 'partner',
  GRAMMAR: 'grammar',
  MAPPING: 'mapping',
  CODE_LIST: 'codeList',
};

/**
 * Where a usage links: the item's own path (Q-140), a partner group's partner list filter, or
 * nothing for an envelope profile, which has no page of its own.
 */
export function usageHref(tenant: string, usage: Pick<Usage, 'kind' | 'id'>): string | null {
  const kind = ITEM_KIND[usage.kind];
  if (kind) return configItemHref(tenant, kind, usage.id);
  if (usage.kind === 'PARTNER_GROUP') {
    return `/t/${encodeURIComponent(tenant)}/config/partners?group=${encodeURIComponent(usage.id)}`;
  }
  return null;
}

/** "Route ORDERS-IN · Orders in", or the kind and id when the item has neither code nor name. */
export function usageLabel(usage: Usage): string {
  const text = [usage.code, usage.name].filter(Boolean).join(' · ') || usage.id;
  return `${CONFIG_KIND_LABEL[usage.kind]} ${text}`;
}
