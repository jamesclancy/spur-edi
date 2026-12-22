import type { PaletteArtifactsQuery, PaletteConfigQuery } from '../gql/graphql';

export interface PaletteItem {
  /** Unique within the palette, also the cmdk item value. */
  key: string;
  group: string;
  label: string;
  hint?: string;
  href: string;
}

// SPEC-Q-140: section 14 gives config screens one path each, without an item path (except the
// mapping studio). The palette opens the screen with `?id=<id>` until WP-509 defines one.
const configHref = (tenant: string, screen: string, id: string) =>
  `/t/${tenant}/config/${screen}?id=${encodeURIComponent(id)}`;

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

/** Config items whose code or name contains the text, case-insensitively, at most 5 per kind. */
export function configItems(tenant: string, data: PaletteConfigQuery, text: string): PaletteItem[] {
  const q = text.trim().toLowerCase();
  if (q.length === 0) return [];
  const coded = (
    group: string,
    screen: string,
    rows: readonly { id: string; code: string; name: string }[],
  ) =>
    rows
      .filter((r) => matches(q, r.code, r.name))
      .slice(0, 5)
      .map((r) => ({
        key: `${screen}:${r.id}`,
        group,
        label: `${r.code} · ${r.name}`,
        href: configHref(tenant, screen, r.id),
      }));
  return [
    ...coded(
      'Partners',
      'partners',
      data.partners.edges.map((e) => e.node),
    ),
    ...coded('Channels', 'channels', data.channels),
    ...coded('Routes', 'routes', data.routes),
    ...data.translationRules
      .filter((r) => matches(q, r.fromMessageType, `${r.fromEditype} ${r.fromMessageType}`))
      .slice(0, 5)
      .map((r) => ({
        key: `translations:${r.id}`,
        group: 'Translation rules',
        label: `${r.fromEditype} ${r.fromMessageType}`,
        href: configHref(tenant, 'translations', r.id),
      })),
    ...data.grammars
      .filter((g) => matches(q, g.messageType, g.title))
      .slice(0, 5)
      .map((g) => ({
        key: `grammars:${g.id}`,
        group: 'Grammars',
        label: g.title ?? `${g.editype} ${g.messageType}`,
        hint: `${g.editype} ${g.messageType}`,
        href: configHref(tenant, 'grammars', g.id),
      })),
    ...data.mappings
      .filter((m) => matches(q, m.code, m.name))
      .slice(0, 5)
      .map((m) => ({
        key: `mappings:${m.id}`,
        group: 'Mappings',
        label: `${m.code} · ${m.name}`,
        href: `/t/${tenant}/config/mappings/${encodeURIComponent(m.id)}`,
      })),
    ...coded('Code lists', 'code-lists', data.codeLists),
  ];
}
