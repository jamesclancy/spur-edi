// Per-item config paths from the section 14 screens table (Q-140, Q-143, CR-020). Trace node
// details, the command palette and every other cross-screen link build config links here.

/** Config item kinds with their own path; `rule` is a translation rule. */
export type ConfigItemKind =
  'partner' | 'channel' | 'route' | 'rule' | 'codeList' | 'grammar' | 'mapping';

/** The config screen path segment for each kind (section 14). */
export const CONFIG_ITEM_SCREEN: Record<ConfigItemKind, string> = {
  partner: 'partners',
  channel: 'channels',
  route: 'routes',
  rule: 'translations',
  codeList: 'code-lists',
  grammar: 'grammars',
  mapping: 'mappings',
};

export interface ConfigItemHrefOptions {
  /** Mapping version number; only the Mapping studio reads it (`?version=<n>`). */
  version?: number;
}

const seg = encodeURIComponent;

/** `/t/<tenant>/config/<screen>/<id>`, with tenant and id URI-encoded. */
export function configItemHref(
  tenant: string,
  kind: ConfigItemKind,
  id: string,
  opts: ConfigItemHrefOptions = {},
): string {
  const path = `/t/${seg(tenant)}/config/${CONFIG_ITEM_SCREEN[kind]}/${seg(id)}`;
  return opts.version === undefined ? path : `${path}?version=${opts.version}`;
}

/** `/t/<tenant>/config/mappings/<mappingId>?version=<n>`: opens one version in the studio. */
export function mappingVersionHref(tenant: string, mappingId: string, version: number): string {
  return configItemHref(tenant, 'mapping', mappingId, { version });
}

/**
 * The "new partner from a model" flow (WP-828), with the model chosen when `modelId` is given.
 */
export function newFromModelHref(tenant: string, modelId?: string): string {
  const path = `/t/${seg(tenant)}/config/partners/new-from`;
  return modelId === undefined ? path : `${path}?model=${seg(modelId)}`;
}
