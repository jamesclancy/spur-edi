'use client';
import { cn, focusRing } from '@spur/ui';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useId } from 'react';
import type { ArtifactFilter, ArtifactListQuery as ListData } from '../gql/graphql';
import { artifactFilterFrom, RANGES, type RangeKey, selectedRange } from '../lib/artifact-filter';
import { ArtifactListQuery } from '../lib/monitoring-queries';
import { isCursorParam, scopedParams, unscopedParams } from '../lib/scoped-params';
import { systemClock } from '../server/clock';
import { clientQuery } from './client-graphql';
import { useScoped, useTenant } from './providers';

/** Monitoring lists refresh this often while the tab is visible (REQ-WEB-006). */
export const REFRESH_MS = 5_000;
export const PAGE_SIZE = 50;

/**
 * TanStack Query polling that pauses while `document.visibilityState` is `hidden`: its focus
 * manager reads the visibility API, and background refetching is off (REQ-WEB-006).
 */
export const refreshOptions = {
  refetchInterval: REFRESH_MS,
  refetchIntervalInBackground: false,
  staleTime: 0,
} as const;

export type ArtifactRow = ListData['artifacts']['edges'][number]['node'];

/**
 * The channel column of the file lists. Left out for a partner-scoped member, whose list asks
 * for no channel because the API refuses it (REQ-SEC-015, Q-1041).
 */
export const CHANNEL_COLUMN: ColumnDef<ArtifactRow> = {
  id: 'channel',
  header: 'Channel',
  cell: ({ row }) => row.original.channel?.code ?? '—',
};

/**
 * One server page of artifacts for the screen's fixed filter and the URL (REQ-WEB-005). With a
 * `prefix`, the list reads its filters and cursor from `<prefix>` params and the shared window.
 */
export function useArtifactList(base: Partial<ArtifactFilter>, prefix?: string) {
  const tenant = useTenant();
  const scoped = useScoped();
  const params = useSearchParams();
  // The unprefixed list ignores prefixed params, so paging another section does not refetch it.
  const key = (prefix ? scopedParams(params, prefix) : unscopedParams(params)).toString();
  const query = useQuery({
    queryKey: ['ArtifactList', tenant, base, key, scoped],
    queryFn: () => {
      const search = new URLSearchParams(key);
      return clientQuery(ArtifactListQuery, tenant, {
        filter: artifactFilterFrom(search, base, systemClock.now()),
        first: PAGE_SIZE,
        after: search.get('after'),
        scoped,
      });
    },
    placeholderData: keepPreviousData,
    ...refreshOptions,
  });
  return {
    rows: query.data?.artifacts.edges.map((e) => e.node) ?? [],
    pageInfo: query.data?.artifacts.pageInfo ?? { hasNextPage: false, endCursor: null },
    loading: query.isPending,
    error: query.error,
    refetch: query.refetch,
  };
}

/** Navigates to the current path with a changed copy of the search params. */
export function useSetParams() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  return (change: (next: URLSearchParams) => void) => {
    const next = new URLSearchParams(params);
    change(next);
    next.delete('after');
    router.push(next.size > 0 ? `${pathname}?${next}` : pathname);
  };
}

const selectClass = cn('rounded-md border border-border bg-surface px-2 py-1 text-sm', focusRing);

/** The required time range (`ArtifactFilter.from`/`to`), kept in the URL (REQ-WEB-005). */
export function TimeRangeSelect() {
  const id = useId();
  const params = useSearchParams();
  const setParams = useSetParams();
  const range = selectedRange(params);
  return (
    <div className="flex flex-col text-sm">
      <label htmlFor={id}>Time range</label>
      <select
        id={id}
        className={selectClass}
        value={range}
        onChange={(e) =>
          setParams((next) => {
            next.set('range', e.target.value);
            next.delete('from');
            next.delete('to');
            // A new window starts every list on the screen at its first page.
            for (const key of [...next.keys()]) if (isCursorParam(key)) next.delete(key);
          })
        }
      >
        {(Object.keys(RANGES) as RangeKey[]).map((key) => (
          <option key={key} value={key}>
            {RANGES[key].label}
          </option>
        ))}
        {range === 'custom' && (
          <option value="custom" disabled>
            {`${params.get('from')} to ${params.get('to')}`}
          </option>
        )}
      </select>
    </div>
  );
}

export interface RunSummary {
  id: string;
  trigger: string;
  status: string;
  /** Left out for a partner-scoped member: the run counts out-of-scope artifacts (Q-1041). */
  counts?: { pending: number; ok: number; error: number };
}

/** What an action started or changed, announced politely to screen readers. */
export function ActionResult({ text }: { text: string | null }) {
  return (
    <p role="status" className="min-h-5 text-sm">
      {text}
    </p>
  );
}

export function describeRun(action: string, run: RunSummary | null | undefined): string {
  if (!run) return `${action}: no run started`;
  const started = `${action} started run ${run.id} (${run.trigger}, ${run.status})`;
  if (!run.counts) return started;
  const { pending, ok, error } = run.counts;
  return `${started}: ${pending} pending, ${ok} ok, ${error} error`;
}

/** Text for the status region when an action request fails (network or GraphQL error). */
export function failedMessage(action: string, error: unknown): string {
  return `${action} failed: ${error instanceof Error ? error.message : 'request failed'}`;
}

export function LoadError({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-sm text-danger">
      Could not load: {error.message}
    </p>
  );
}

/** Select options for a URL filter whose values are enum names. */
export function optionsOf(values: readonly string[]): { value: string; label: string }[] {
  return values.map((value) => ({ value, label: value }));
}

export const ARTIFACT_STATUS_OPTIONS = optionsOf([
  'QUEUED',
  'PROCESSING',
  'OK',
  'ERROR',
  'DISCARDED',
  'SUPERSEDED',
]);
