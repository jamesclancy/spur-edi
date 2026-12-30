'use client';
import { Button, cn, focusRing, Input, StatusBadge, Time } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { rangeWindow } from '../../lib/artifact-filter';
import { asIso, kindLabel, STATUS_LABEL, statusTone, traceHref } from '../../lib/trace';
import { TraceRecentFilesQuery, TraceSearchQuery } from '../../lib/trace-query';
import {
  artifactLabel,
  mergeSearch,
  type SearchRow,
  searchText,
  searchVariables,
} from '../../lib/trace-search';
import { systemClock } from '../../server/clock';
import { clientQuery } from '../client-graphql';
import { LoadError } from '../monitoring';
import { useTenant } from '../providers';
import { PartnerPair } from './partner-name';

// SPEC-Q-1048: the Trace landing page (WP-843). One search over business ref, control ref,
// filename and artifact id with the command palette's rules, and the 10 newest inbound files of
// the last 7 days. It asks for no payload field and offers no Operator action, so every role gets
// the same page; a partner-scoped member sees only what the API returns in scope (Q-966).

const INPUT_ID = 'trace-search-q';
const th = 'px-2 py-1 text-left font-medium text-fg-muted';
const td = 'px-2 py-1 align-top';
const link = cn('rounded underline', focusRing);

function Table({
  labelledBy,
  head,
  children,
}: {
  labelledBy: string;
  head: string[];
  children: ReactNode;
}) {
  return (
    <div className="overflow-x-auto">
      <table aria-labelledby={labelledBy} className="w-full text-sm">
        <thead>
          <tr className="border-b border-border">
            {head.map((h) => (
              <th key={h} scope="col" className={th}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const partnersOf = (row: SearchRow) => (
  <span className="block max-w-64">
    <PartnerPair partners={{ kind: 'stored', from: row.fromPartner, to: row.toPartner }} />
  </span>
);

const status = (row: SearchRow) => (
  <StatusBadge tone={statusTone(row.status)}>{STATUS_LABEL[row.status]}</StatusBadge>
);

function SearchResults({ q }: { q: string }) {
  const tenant = useTenant();
  const search = useQuery({
    queryKey: ['TraceSearch', tenant, q],
    queryFn: () => clientQuery(TraceSearchQuery, tenant, searchVariables(q, systemClock.now())),
  });
  if (search.isPending) return <p className="text-sm text-fg-muted">Searching…</p>;
  if (search.isError) return <LoadError error={search.error} />;
  const { rows, more } = mergeSearch(search.data);
  if (rows.length === 0) return <p>No artifact found</p>;
  return (
    <>
      {more && <p className="text-sm">More results exist; refine the search.</p>}
      <Table
        labelledBy="trace-results-h"
        head={[
          'Artifact',
          'Business ref',
          'Control ref',
          'Filename',
          'Partners',
          'Status',
          'Created',
        ]}
      >
        {rows.map((row) => (
          <tr key={row.id} className="border-b border-border">
            <td className={td}>
              <Link
                className={link}
                href={traceHref(tenant, row.id)}
                aria-label={`Open trace of ${artifactLabel(row)} (${row.id})`}
              >
                {kindLabel(row)}
              </Link>
            </td>
            <td className={cn(td, 'break-all')}>{row.businessRef ?? '–'}</td>
            <td className={cn(td, 'break-all')}>{row.controlRef ?? '–'}</td>
            <td className={cn(td, 'break-all')}>{row.filename ?? '–'}</td>
            <td className={td}>{partnersOf(row)}</td>
            <td className={td}>{status(row)}</td>
            <td className={td}>
              <Time value={asIso(row.createdAt)} />
            </td>
          </tr>
        ))}
      </Table>
    </>
  );
}

function RecentFiles() {
  const tenant = useTenant();
  const recent = useQuery({
    queryKey: ['TraceRecentFiles', tenant],
    queryFn: () => clientQuery(TraceRecentFilesQuery, tenant, rangeWindow('7d', systemClock.now())),
  });
  const rows = recent.data?.artifacts.edges.map((e) => e.node) ?? [];
  return (
    <section aria-labelledby="trace-recent-h" className="flex flex-col gap-2">
      <h2 id="trace-recent-h" className="text-lg font-semibold">
        Recent inbound files
      </h2>
      {recent.isPending ? (
        <p className="text-sm text-fg-muted">Loading…</p>
      ) : recent.isError ? (
        <LoadError error={recent.error} />
      ) : rows.length === 0 ? (
        <p>No inbound files in the last 7 days</p>
      ) : (
        <Table labelledBy="trace-recent-h" head={['Received', 'File', 'Partners', 'Status']}>
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-border">
              <td className={td}>
                <Time value={asIso(row.createdAt)} />
              </td>
              <td className={cn(td, 'break-all')}>
                <Link
                  className={link}
                  href={traceHref(tenant, row.id)}
                  aria-label={`Open trace of ${artifactLabel(row)}`}
                >
                  {row.filename ?? row.id}
                </Link>
              </td>
              <td className={td}>{partnersOf(row)}</td>
              <td className={td}>{status(row)}</td>
            </tr>
          ))}
        </Table>
      )}
      <p>
        <Link className={link} href={`/t/${tenant}/inbound`}>
          See all inbound files
        </Link>
      </p>
    </section>
  );
}

/** The Trace screen without an id: find an artifact, or open a recent file (section 14). */
export function TraceLanding() {
  const tenant = useTenant();
  const router = useRouter();
  const raw = useSearchParams().get('q') ?? '';
  const q = searchText(raw);
  const [text, setText] = useState(raw);
  // The back button changes `?q=`; the input follows it (REQ-WEB-005).
  useEffect(() => setText(raw), [raw]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    const query = value ? `?${new URLSearchParams({ q: value })}` : '';
    router.push(`/t/${tenant}/trace${query}`);
  };
  return (
    <div className="mt-4 flex flex-col gap-6">
      <search>
        <form onSubmit={submit} className="flex flex-col gap-1">
          <label htmlFor={INPUT_ID} className="text-sm font-medium">
            Business ref, control ref, filename or artifact id
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={INPUT_ID}
              type="search"
              className="w-full max-w-md"
              value={text}
              maxLength={200}
              onChange={(e) => setText(e.target.value)}
            />
            <Button type="submit">Search</Button>
          </div>
          {raw.trim() !== '' && q === null && (
            <p className="text-sm text-fg-muted">Enter 2 to 200 characters to search.</p>
          )}
        </form>
      </search>
      {q !== null && (
        <section aria-labelledby="trace-results-h" className="flex flex-col gap-2">
          <h2 id="trace-results-h" className="text-lg font-semibold">
            Search results
          </h2>
          <SearchResults q={q} />
        </section>
      )}
      <RecentFiles />
    </div>
  );
}
