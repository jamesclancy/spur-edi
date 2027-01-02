import type {
  PaletteArtifactsQuery,
  PaletteConfigQuery,
  PalettePartnersQuery,
} from '../gql/graphql';
import { listHref, PARTNER_RANGE } from './artifact-filter';
import { type ConfigItemKind, configItemHref } from './config-paths';

export interface PaletteItem {
  /** Unique within the palette, also the cmdk item value. */
  key: string;
  group: string;
  label: string;
  hint?: string;
  href: string;
}

const matches = (q: string, ...values: (string | null | undefined)[]) =>
  values.some((v) => v?.toLowerCase().includes(q));

/** Artifacts from the three searches, deduplicated, each opening its trace (REQ-WEB-010). */
export function artifactItems(tenant: string, data: PaletteArtifactsQuery): PaletteItem[] {
  const seen = new Set<string>();
  const items: PaletteItem[] = [];
  for (const edge of [...data.byRef.edges, ...data.byControl.edges, ...data.byFile.edges]) {
    const a = edge.node;
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const label = [a.businessRef, a.controlRef, a.filename].filter(Boolean).join(' · ') || a.id;
    items.push({
      key: `artifact:${a.id}`,
      group: 'Artifacts',
      label,
      hint: `${a.kind.toLowerCase()} ${a.direction.toLowerCase()}`,
      href: `/t/${tenant}/trace/${encodeURIComponent(a.id)}`,
    });
  }
  return items;
}

/**
 * Partners the server matched by code or name, each opening its per-item path (REQ-WEB-010, Q-140).
 * The server already filtered and capped them, so they are not matched again here.
 */
export function partnerItems(tenant: string, data: PalettePartnersQuery): PaletteItem[] {
  return data.partners.edges.map(({ node: p }) => ({
    key: `partner:${p.id}`,
    group: 'Partners',
    label: `${p.code} · ${p.name}`,
    href: configItemHref(tenant, 'partner', p.id),
  }));
}

/** WP-856: "Documents for CODE" for each partner found, opening Documents filtered to it. */
export function partnerDocumentItems(tenant: string, data: PalettePartnersQuery): PaletteItem[] {
  return data.partners.edges.map(({ node: p }) => ({
    key: `partner-documents:${p.id}`,
    group: 'Partner documents',
    label: `Documents for ${p.code}`,
    hint: p.name,
    href: listHref(encodeURIComponent(tenant), 'documents', {
      partnerId: p.id,
      range: PARTNER_RANGE,
    }),
  }));
}

/**
 * Config items other than partners whose code or name contains the text, case-insensitively, at most 5 per kind. Each
 * opens the item at its section 14 per-item path (Q-140, decided).
 */
export function configItems(tenant: string, data: PaletteConfigQuery, text: string): PaletteItem[] {
  const q = text.trim().toLowerCase();
  if (q.length === 0) return [];
  const item = (kind: ConfigItemKind, id: string) => ({
    key: `${kind}:${id}`,
    href: configItemHref(tenant, kind, id),
  });
  const coded = (
    group: string,
    kind: ConfigItemKind,
    rows: readonly { id: string; code: string; name: string }[],
  ) =>
    rows
      .filter((r) => matches(q, r.code, r.name))
      .slice(0, 5)
      .map((r) => ({ ...item(kind, r.id), group, label: `${r.code} · ${r.name}` }));
  return [
    ...coded('Channels', 'channel', data.channels),
    ...coded('Routes', 'route', data.routes),
    ...data.translationRules
      .filter((r) => matches(q, r.fromMessageType, `${r.fromEditype} ${r.fromMessageType}`))
      .slice(0, 5)
      .map((r) => ({
        ...item('rule', r.id),
        group: 'Translation rules',
        label: `${r.fromEditype} ${r.fromMessageType}`,
      })),
    ...data.grammars
      .filter((g) => matches(q, g.messageType, g.title))
      .slice(0, 5)
      .map((g) => ({
        ...item('grammar', g.id),
        group: 'Grammars',
        label: g.title ?? `${g.editype} ${g.messageType}`,
        hint: `${g.editype} ${g.messageType}`,
      })),
    ...data.mappings
      .filter((m) => matches(q, m.code, m.name))
      .slice(0, 5)
      .map((m) => ({
        ...item('mapping', m.id),
        group: 'Mappings',
        label: `${m.code} · ${m.name}`,
      })),
    ...coded('Code lists', 'codeList', data.codeLists),
  ];
}
