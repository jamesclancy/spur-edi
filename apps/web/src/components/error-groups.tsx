'use client';
import Link from 'next/link';
import type { ArtifactRow } from './monitoring';
import { PARTNER_FILTER } from './partner-picker';

export type GroupBy = 'code' | 'partner';
export type PartnerOf = (r: ArtifactRow) => { id: string; code: string } | null;

/** The URL filters of both Errors lists; the rejected list keeps its own under a prefix. */
export const ERRORS_FILTERS = [
  PARTNER_FILTER,
  { id: 'messageType', label: 'Message type' },
  { id: 'filename', label: 'Filename' },
  { id: 'businessRef', label: 'Business reference' },
];

export const codeOf = (r: ArtifactRow) => r.error?.code ?? 'UNKNOWN';

/**
 * One page of the Errors queue grouped by error code or partner (section 14 Errors, Q-078): the
 * rows filtered to the `code` drill-down and sorted by group, with each group's count.
 */
export function groupRows(
  rows: readonly ArtifactRow[],
  groupBy: GroupBy,
  code: string | null,
  partnerOf: PartnerOf,
) {
  const groupKey = (r: ArtifactRow) =>
    groupBy === 'code' ? codeOf(r) : (partnerOf(r)?.code ?? 'No partner');
  const sorted = rows
    .filter((r) => !code || codeOf(r) === code)
    .toSorted((a, b) => groupKey(a).localeCompare(groupKey(b)));
  const groups = new Map<string, { count: number; partnerId?: string }>();
  for (const r of sorted) {
    const g = groups.get(groupKey(r)) ?? { count: 0, partnerId: partnerOf(r)?.id };
    groups.set(groupKey(r), { ...g, count: g.count + 1 });
  }
  return { rows: sorted, groups };
}

/** A copy of the params with one key set or removed, back on the list's first page. */
export function withParam(
  params: URLSearchParams,
  key: string,
  value: string,
  cursor = 'after',
): string {
  const next = new URLSearchParams(params);
  if (value) next.set(key, value);
  else next.delete(key);
  next.delete(cursor);
  return next.toString();
}

/**
 * The group links of one list: a code group drills into `<prefix>code`, a partner group into the
 * server-side `<prefix>partnerId` filter.
 */
export function GroupLinks(props: {
  label: string;
  params: URLSearchParams;
  groupBy: GroupBy;
  groups: Map<string, { count: number; partnerId?: string }>;
  code: string | null;
  prefix?: string;
}) {
  const { params, groupBy, groups, code, prefix = '' } = props;
  const link = (key: string, value: string) =>
    `?${withParam(params, `${prefix}${key}`, value, `${prefix}after`)}`;
  return (
    <section aria-label={props.label} className="flex flex-wrap gap-2 text-sm">
      {[...groups].map(([key, g]) => (
        <Link
          key={key}
          className="rounded border border-border px-2 py-0.5 underline"
          href={groupBy === 'code' ? link('code', key) : link('partnerId', g.partnerId ?? '')}
        >
          {key}: {g.count}
        </Link>
      ))}
      {code && (
        <Link className="underline" href={link('code', '')}>
          Show all codes
        </Link>
      )}
    </section>
  );
}
