'use client';
import {
  Button,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  focusRing,
  RoleGate,
  Time,
} from '@spur/ui';
import type { ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import type { ArtifactFilter } from '../gql/graphql';
import { errorsById, mappingHref } from '../lib/error-links';
import { DiscardArtifactsMutation, RetryArtifactsMutation } from '../lib/monitoring-queries';
import { clientQuery } from './client-graphql';
import { codeOf, ERRORS_FILTERS, type GroupBy, GroupLinks, groupRows } from './error-groups';
import {
  ActionResult,
  type ArtifactRow,
  describeRun,
  failedMessage,
  LoadError,
  TimeRangeSelect,
  useArtifactList,
  useSetParams,
} from './monitoring';
import { useScoped, useTenant } from './providers';
import { RejectedSection } from './rejected-files';
import { UrlDataTable } from './url-data-table';

const BASE: Partial<ArtifactFilter> = { status: ['ERROR'] };

const partnerOf = (r: ArtifactRow) => r.fromPartner ?? r.toPartner ?? null;

/**
 * The error work queue (section 14 Errors). `ArtifactFilter` has no error code and `Stats` no
 * partner breakdown (Q-078), so grouping, and the `code` drill-down from the Dashboard, apply to
 * the loaded page; a partner group links to the server-side `partnerId` filter. Files a partner
 * rejected stay `ok` (Q-258, CR-034), so they list in their own section below (Q-290, WP-507b).
 */
export function ErrorsScreen() {
  const tenant = useTenant();
  const scoped = useScoped();
  const params = useSearchParams();
  const setParams = useSetParams();
  const list = useArtifactList(BASE);
  const groupBy: GroupBy = params.get('group') === 'partner' ? 'partner' : 'code';
  const code = params.get('code');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [rowErrors, setRowErrors] = useState<Map<string, string>>(new Map());
  const [result, setResult] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const { rows, groups } = groupRows(list.rows, groupBy, code, partnerOf);
  const ids = rows.filter((r) => selected.has(r.id)).map((r) => r.id);
  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const finish = (text: string, errors: Map<string, string>) => {
    setResult([text, errors.get('')].filter(Boolean).join('. '));
    setRowErrors(errors);
    setSelected(new Set());
    void list.refetch();
  };
  const retry = async () => {
    try {
      const { retryArtifacts: p } = await clientQuery(RetryArtifactsMutation, tenant, {
        ids,
        scoped,
      });
      finish(describeRun('Retry', p.run), errorsById(ids, p.errors));
    } catch (error) {
      setResult(failedMessage('Retry', error));
    }
  };
  const discard = async (reason: string) => {
    try {
      const { discardArtifacts: p } = await clientQuery(DiscardArtifactsMutation, tenant, {
        ids,
        reason,
      });
      setDiscardOpen(false);
      finish(`Discarded ${p.affected} of ${ids.length}`, errorsById(ids, p.errors));
    } catch (error) {
      setDiscardOpen(false);
      setResult(failedMessage('Discard', error));
    }
  };
  const columns: ColumnDef<ArtifactRow>[] = [
    {
      id: 'select',
      header: () => (
        <input
          type="checkbox"
          aria-label="Select all on this page"
          className={focusRing}
          checked={rows.length > 0 && ids.length === rows.length}
          onChange={(e) => setSelected(new Set(e.target.checked ? rows.map((r) => r.id) : []))}
        />
      ),
      cell: ({ row }) => (
        <input
          type="checkbox"
          aria-label={`Select ${row.original.filename ?? row.original.businessRef ?? row.original.id}`}
          className={focusRing}
          checked={selected.has(row.original.id)}
          onChange={(e) => toggle(row.original.id, e.target.checked)}
        />
      ),
    },
    { id: 'createdAt', header: 'When', cell: ({ row }) => <Time value={row.original.createdAt} /> },
    { id: 'code', header: 'Error code', cell: ({ row }) => codeOf(row.original) },
    { id: 'message', header: 'Message', cell: ({ row }) => row.original.error?.message ?? '—' },
    {
      id: 'partner',
      header: 'Partner',
      cell: ({ row }) => partnerOf(row.original)?.code ?? '—',
    },
    {
      id: 'what',
      header: 'Artifact',
      cell: ({ row }) =>
        row.original.filename ?? row.original.businessRef ?? row.original.kind.toLowerCase(),
    },
    {
      id: 'links',
      header: 'Open',
      cell: ({ row }) => {
        // SPEC-Q-222: no role check on the link; the Errors route keeps its section 14 role.
        const mapping = mappingHref(tenant, row.original);
        return (
          <div className="flex gap-2">
            <Link className="underline" href={`/t/${tenant}/trace/${row.original.id}`}>
              Trace
            </Link>
            {mapping && (
              <Link className="underline" href={mapping}>
                Open mapping
              </Link>
            )}
          </div>
        );
      },
    },
    {
      id: 'result',
      header: 'Action result',
      cell: ({ row }) => {
        const message = rowErrors.get(row.original.id);
        return message ? <span className="text-danger">{message}</span> : null;
      },
    },
  ];
  return (
    <div className="mt-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-4">
        <TimeRangeSelect />
        <fieldset className="flex gap-3 text-sm">
          <legend>Group by</legend>
          {(['code', 'partner'] as const).map((g) => (
            <label key={g} className="flex items-center gap-1">
              <input
                type="radio"
                name="group"
                className={focusRing}
                checked={groupBy === g}
                onChange={() => setParams((next) => next.set('group', g))}
              />
              {g === 'code' ? 'Error code' : 'Partner'}
            </label>
          ))}
        </fieldset>
      </div>
      <GroupLinks
        label="Groups on this page"
        params={params}
        groupBy={groupBy}
        groups={groups}
        code={code}
      />
      <div className="flex gap-2">
        <RoleGate capability="retry">
          <Button disabled={ids.length === 0} onClick={retry}>
            Retry selected ({ids.length})
          </Button>
        </RoleGate>
        <RoleGate capability="discard">
          <Button variant="danger" disabled={ids.length === 0} onClick={() => setDiscardOpen(true)}>
            Discard selected ({ids.length})
          </Button>
        </RoleGate>
      </div>
      <ActionResult text={result} />
      <LoadError error={list.error} />
      <UrlDataTable
        caption="Errors"
        columns={columns}
        rows={rows}
        pageInfo={list.pageInfo}
        filters={ERRORS_FILTERS}
      />
      <DiscardDialog
        open={discardOpen}
        count={ids.length}
        onOpenChange={setDiscardOpen}
        onConfirm={discard}
      />
      <RejectedSection groupBy={groupBy} />
    </div>
  );
}

/** Discard needs a non-empty reason before it calls `discardArtifacts` (section 14). */
export function DiscardDialog(props: {
  open: boolean;
  count: number;
  onOpenChange: (open: boolean) => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const id = useId();
  const [reason, setReason] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (reason.trim()) void props.onConfirm(reason.trim()).then(() => setReason(''));
  };
  return (
    <DialogRoot open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent>
        <DialogTitle className="text-lg font-semibold">Discard {props.count} artifacts</DialogTitle>
        <DialogDescription className="mb-3 text-sm text-fg-muted">
          Discarded artifacts are not processed again. A reason is required.
        </DialogDescription>
        <form onSubmit={submit} className="flex flex-col gap-3">
          <label htmlFor={id} className="text-sm">
            Reason
          </label>
          <textarea
            id={id}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={`rounded-md border border-border bg-surface p-2 text-sm ${focusRing}`}
          />
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="secondary">Cancel</Button>
            </DialogClose>
            <Button type="submit" variant="danger" disabled={reason.trim() === ''}>
              Discard
            </Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}
