/** Table state as it lives in URL search params, so a link restores the view (REQ-WEB-005). */
export interface TableState {
  /** `sort=field` ascending, `sort=-field` descending. */
  sort: { id: string; desc: boolean } | null;
  /** One search param per filter id. */
  filters: Record<string, string>;
  /** `after=<cursor>`: the server page to fetch; absent means the first page. */
  after: string | null;
}

export function readTableState(
  params: URLSearchParams,
  filterIds: readonly string[] = [],
): TableState {
  const raw = params.get('sort');
  const sort = raw ? { id: raw.replace(/^-/, ''), desc: raw.startsWith('-') } : null;
  const filters: Record<string, string> = {};
  for (const id of filterIds) {
    const value = params.get(id);
    if (value) filters[id] = value;
  }
  return { sort, filters, after: params.get('after') };
}

/** Applies a change to the params; any change other than paging returns to the first page. */
export function writeTableState(
  params: URLSearchParams,
  patch: Partial<TableState>,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (patch.sort !== undefined) {
    if (patch.sort) next.set('sort', `${patch.sort.desc ? '-' : ''}${patch.sort.id}`);
    else next.delete('sort');
  }
  for (const [id, value] of Object.entries(patch.filters ?? {})) {
    if (value) next.set(id, value);
    else next.delete(id);
  }
  if (patch.after) next.set('after', patch.after);
  else next.delete('after');
  return next;
}
