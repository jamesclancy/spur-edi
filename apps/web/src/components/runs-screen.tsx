'use client';
import { Button, focusRing, RoleGate, Time } from '@spur/ui';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { useSearchParams } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import type { RunListQuery as RunListData } from '../gql/graphql';
import { RunListQuery, RunQuery, RunRouteMutation, RunRouteRoutesQuery } from '../lib/run-queries';
import { formatDuration, RUN_STATUSES, RUN_TRIGGERS, runFilterFrom } from '../lib/runs';
import { systemClock } from '../server/clock';
import { clientQuery } from './client-graphql';
import {
  ActionResult,
  describeRun,
  failedMessage,
  LoadError,
  optionsOf,
  PAGE_SIZE,
  refreshOptions,
  TimeRangeSelect,
} from './monitoring';
import { useTenant } from './providers';
import { UrlDataTable } from './url-data-table';

/** How often "Run route now" polls `run(id)` until the run ends (REQ-API-009). */
export const RUN_POLL_MS = 1_000;
/** "Run route now" stops polling after this many `run(id)` checks (about two minutes). */
export const RUN_POLL_MAX_CHECKS = 120;

export const RUN_FILTERS = [
  { id: 'status', label: 'Status', options: optionsOf(RUN_STATUSES) },
  { id: 'trigger', label: 'Trigger', options: optionsOf(RUN_TRIGGERS) },
  { id: 'routeId', label: 'Route id' },
];

type RunRow = RunListData['runs']['edges'][number]['node'];

/** One server page of runs for the URL filter, refreshed while visible (REQ-WEB-005, 006). */
function useRunList() {
  const tenant = useTenant();
  const key = useSearchParams().toString();
  const query = useQuery({
    queryKey: ['RunList', tenant, key],
    queryFn: () => {
      const search = new URLSearchParams(key);
      return clientQuery(RunListQuery, tenant, {
        filter: runFilterFrom(search, systemClock.now()),
        first: PAGE_SIZE,
        after: search.get('after'),
      });
    },
    placeholderData: keepPreviousData,
    ...refreshOptions,
  });
  return {
    rows: query.data?.runs.edges.map((e) => e.node) ?? [],
    pageInfo: query.data?.runs.pageInfo ?? { hasNextPage: false, endCursor: null },
    error: query.error,
    refetch: query.refetch,
  };
}

const columns: ColumnDef<RunRow>[] = [
  {
    id: 'startedAt',
    header: 'Started',
    cell: ({ row }) => <Time value={row.original.startedAt} />,
  },
  { id: 'trigger', header: 'Trigger', cell: ({ row }) => row.original.trigger },
  { id: 'route', header: 'Route', cell: ({ row }) => row.original.route?.code ?? '—' },
  { id: 'status', header: 'Status', cell: ({ row }) => row.original.status },
  { id: 'pending', header: 'Pending', cell: ({ row }) => row.original.counts.pending },
  { id: 'ok', header: 'OK', cell: ({ row }) => row.original.counts.ok },
  { id: 'error', header: 'Error', cell: ({ row }) => row.original.counts.error },
  {
    id: 'duration',
    header: 'Duration',
    cell: ({ row }) => formatDuration(row.original.startedAt, row.original.endedAt),
  },
];

/** Runs with trigger, status, counts and duration (section 14 Runs); run a route for operators. */
export function RunsScreen() {
  const list = useRunList();
  return (
    <div className="mt-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-4">
        <TimeRangeSelect />
        <RoleGate capability="runRoute">
          <RunRouteNow onEnded={() => void list.refetch()} />
        </RoleGate>
      </div>
      <LoadError error={list.error} />
      <UrlDataTable
        caption="Runs"
        columns={columns}
        rows={list.rows}
        pageInfo={list.pageInfo}
        filters={RUN_FILTERS}
      />
    </div>
  );
}

/** Calls `runRoute`, then polls `run(id)` until its status is not `RUNNING` (REQ-API-009). */
export function RunRouteNow({ onEnded }: { onEnded: () => void }) {
  const tenant = useTenant();
  const id = useId();
  const [routeId, setRouteId] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const checks = useRef(0);
  const routes = useQuery({
    queryKey: ['RunRouteRoutes', tenant],
    queryFn: () => clientQuery(RunRouteRoutesQuery, tenant),
  });
  const polled = useQuery({
    queryKey: ['RunStatus', tenant, runId],
    queryFn: async () => {
      checks.current += 1;
      const data = await clientQuery(RunQuery, tenant, { id: runId ?? '' });
      return { run: data.run, checks: checks.current };
    },
    enabled: runId !== null,
    refetchInterval: (q) =>
      q.state.data?.run?.status === 'RUNNING' && q.state.data.checks < RUN_POLL_MAX_CHECKS
        ? RUN_POLL_MS
        : false,
    refetchIntervalInBackground: false,
  });
  const { data, error: pollError } = polled;
  useEffect(() => {
    if (runId === null) return;
    let text: string | null = null;
    if (pollError) {
      text = failedMessage(`Checking run ${runId}`, pollError);
    } else if (data && !data.run) {
      text = `Run ${runId} was not found; check the Runs list`;
    } else if (data?.run && data.run.status !== 'RUNNING') {
      const { pending, ok, error } = data.run.counts;
      text = `Run ${data.run.id} ended ${data.run.status}: ${pending} pending, ${ok} ok, ${error} error`;
    } else if (data?.run && data.checks >= RUN_POLL_MAX_CHECKS) {
      text = `Run ${runId} is still running after ${RUN_POLL_MAX_CHECKS} checks; stopped checking. Follow it in the Runs list`;
    }
    if (text === null) return;
    setResult(text);
    setRunId(null);
    onEnded();
  }, [runId, data, pollError, onEnded]);
  const start = async () => {
    try {
      const { runRoute: p } = await clientQuery(RunRouteMutation, tenant, { routeId });
      const errors = p.errors.map((e) => e.message).join('; ');
      setResult(errors || describeRun('Run route now', p.run));
      checks.current = 0;
      if (p.run) setRunId(p.run.id);
    } catch (error) {
      setResult(failedMessage('Run route now', error));
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-end gap-2">
        <div className="flex flex-col text-sm">
          <label htmlFor={id}>Route</label>
          <select
            id={id}
            value={routeId}
            onChange={(e) => setRouteId(e.target.value)}
            className={`rounded-md border border-border bg-surface px-2 py-1 text-sm ${focusRing}`}
          >
            <option value="">Choose a route</option>
            {(routes.data?.routes ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.code} · {r.name}
              </option>
            ))}
          </select>
        </div>
        <Button disabled={routeId === '' || runId !== null} onClick={start}>
          Run route now
        </Button>
      </div>
      <ActionResult text={result} />
    </div>
  );
}
