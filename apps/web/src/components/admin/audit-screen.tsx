'use client';
import { Button, cn, focusRing, Input, Time } from '@spur/ui';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Fragment, useId, useState } from 'react';
import {
  AUDIT_EXPORT_PAGE_SIZE,
  AUDIT_FILTER_PARAMS,
  type AuditPage,
  type AuditRow,
  auditCsv,
  auditFilterFrom,
  auditJson,
  collectAuditEvents,
  fromLocalInput,
  toLocalInput,
} from '../../lib/admin';
import { AuditEventsQuery } from '../../lib/admin-documents';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';
import { JsonDiff } from './json-diff';

const TEXT_FILTERS = [
  { id: 'entityType', label: 'Entity type', placeholder: 'partner' },
  { id: 'entityId', label: 'Entity id', placeholder: 'UUID' },
  { id: 'actorId', label: 'Actor id', placeholder: 'UUID' },
  { id: 'action', label: 'Action', placeholder: 'upsertPartner' },
] as const;

/** Starts a browser download of `text` as `filename`. */
function download(text: string, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/**
 * Audit log (section 14): events for the filters in the URL (REQ-WEB-005), a before and after
 * diff per row, and an export of exactly the filtered events built from all pages (REQ-SEC-008).
 */
export function AuditScreen({ page }: { page: AuditPage }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const navigate = (next: URLSearchParams) =>
    router.push(next.size ? `${pathname}?${next}` : pathname);
  return (
    <div className="mt-4 flex flex-col gap-4">
      <AuditFilters params={params} onApply={navigate} />
      <AuditExport params={params} />
      <AuditTable rows={page.rows} />
      <nav aria-label="Audit events pages" className="flex gap-2">
        <Button
          variant="secondary"
          disabled={!params.get('after')}
          onClick={() => {
            const next = new URLSearchParams(params);
            next.delete('after');
            navigate(next);
          }}
        >
          First page
        </Button>
        <Button
          variant="secondary"
          disabled={!page.pageInfo.hasNextPage || !page.pageInfo.endCursor}
          onClick={() => {
            const next = new URLSearchParams(params);
            next.set('after', page.pageInfo.endCursor ?? '');
            navigate(next);
          }}
        >
          Next page
        </Button>
      </nav>
    </div>
  );
}

function AuditFilters({
  params,
  onApply,
}: {
  params: URLSearchParams;
  onApply(next: URLSearchParams): void;
}) {
  const id = useId();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = new URLSearchParams();
    for (const name of AUDIT_FILTER_PARAMS) {
      const raw = String(data.get(name) ?? '').trim();
      const value = name === 'from' || name === 'to' ? fromLocalInput(raw) : raw;
      if (value) next.set(name, value);
    }
    onApply(next); // a filter change starts again at the first page
  };
  const clear = () => onApply(new URLSearchParams());
  return (
    <form
      aria-label="Audit filters"
      onSubmit={submit}
      // Remount when the URL changes so the inputs show the URL's values.
      key={params.toString()}
      className="flex flex-wrap items-end gap-2"
    >
      {TEXT_FILTERS.map((f) => (
        <div key={f.id} className="flex flex-col text-sm">
          <label htmlFor={`${id}-${f.id}`}>{f.label}</label>
          <Input
            id={`${id}-${f.id}`}
            name={f.id}
            placeholder={f.placeholder}
            defaultValue={params.get(f.id) ?? ''}
          />
        </div>
      ))}
      {(['from', 'to'] as const).map((name) => (
        <div key={name} className="flex flex-col text-sm">
          <label htmlFor={`${id}-${name}`}>{name === 'from' ? 'From' : 'To'}</label>
          <Input
            id={`${id}-${name}`}
            name={name}
            type="datetime-local"
            defaultValue={toLocalInput(params.get(name))}
          />
        </div>
      ))}
      <Button type="submit" variant="secondary">
        Apply filters
      </Button>
      <Button variant="secondary" onClick={clear}>
        Clear filters
      </Button>
    </form>
  );
}

function AuditExport({ params }: { params: URLSearchParams }) {
  const tenant = useTenant();
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (format: 'csv' | 'json') => {
    setBusy(true);
    setStatus({ ok: true, text: 'Reading the audit log…' });
    try {
      const filter = auditFilterFrom(params);
      const rows = await collectAuditEvents(async (after) => {
        const d = await clientQuery(AuditEventsQuery, tenant, {
          filter,
          first: AUDIT_EXPORT_PAGE_SIZE,
          after,
        });
        return {
          rows: d.auditEvents.edges.map((e) => e.node),
          pageInfo: d.auditEvents.pageInfo,
        };
      });
      const name = `audit-${tenant}.${format}`;
      if (format === 'csv') download(auditCsv(rows), name, 'text/csv;charset=utf-8');
      else download(auditJson(rows), name, 'application/json');
      setStatus({
        ok: true,
        text: `Exported ${rows.length} ${rows.length === 1 ? 'event' : 'events'}`,
      });
    } catch (error) {
      setStatus({
        ok: false,
        text: `Export failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" disabled={busy} onClick={() => run('csv')}>
        Export CSV
      </Button>
      <Button variant="secondary" disabled={busy} onClick={() => run('json')}>
        Export JSON
      </Button>
      <p role="status" className={cn('text-sm', status && !status.ok && 'text-danger')}>
        {status?.text}
      </p>
    </div>
  );
}

function AuditTable({ rows }: { rows: AuditRow[] }) {
  const id = useId();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (rowId: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  return (
    <table className="w-full border-collapse text-sm">
      <caption className="sr-only">Audit events</caption>
      <thead>
        <tr className="border-b border-border text-left">
          {['Time', 'Actor', 'Action', 'Entity type', 'Entity id', 'Changes'].map((h) => (
            <th key={h} scope="col" className="px-2 py-1.5 font-medium">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const expanded = open.has(row.id);
          const detail = `${id}-${row.id}`;
          return (
            <Fragment key={row.id}>
              <tr className="border-b border-border">
                <td className="px-2 py-1.5">
                  <Time value={row.at} />
                </td>
                <td className="px-2 py-1.5">{row.actor?.name ?? row.actor?.email ?? 'System'}</td>
                <td className="px-2 py-1.5 font-mono">{row.action}</td>
                <td className="px-2 py-1.5">{row.entityType}</td>
                <td className="px-2 py-1.5 font-mono text-xs">{row.entityId ?? '—'}</td>
                <td className="px-2 py-1.5">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={detail}
                    onClick={() => toggle(row.id)}
                    className={cn('rounded underline', focusRing)}
                  >
                    {expanded ? 'Hide' : 'Show'} changes
                    <span className="sr-only">
                      {' '}
                      for {row.action} {row.entityType}
                    </span>
                  </button>
                </td>
              </tr>
              {expanded && (
                <tr id={detail} className="border-b border-border">
                  <td colSpan={6} className="px-2 py-2">
                    <JsonDiff
                      label={`Before and after for ${row.action} ${row.entityType}`}
                      before={row.before}
                      after={row.after}
                    />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
        {rows.length === 0 && (
          <tr>
            <td colSpan={6} className="px-2 py-6 text-center text-fg-muted">
              No events match the filters
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}
