'use client';
import { cn, focusRing, RoleGate } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import type { GrammarListQuery as GrammarListResult } from '../../gql/graphql';
import { GrammarListQuery } from '../../lib/grammars/documents';
import { EDITYPES, editypeLabel } from '../../lib/routing-forms';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { NewGrammar } from './new-grammar';

type Row = GrammarListResult['grammars'][number];

/**
 * Grammars screen list: shared packs and tenant grammars (WP-510). Filters live in the URL. The
 * "New grammar" action starts a draft (WP-825).
 */
export function GrammarList() {
  const tenant = useTenant();
  const params = useSearchParams();
  const rawEditype = params.get('editype')?.trim().toUpperCase();
  const editype = EDITYPES.find((e) => e === rawEditype);
  const search = params.get('search')?.trim() || undefined;
  const query = useQuery({
    queryKey: ['grammars', tenant, editype ?? null, search ?? null],
    queryFn: () => clientQuery(GrammarListQuery, tenant, { editype, search }),
  });
  const columns: ColumnDef<Row, unknown>[] = [
    {
      id: 'messageType',
      header: 'Message type',
      cell: ({ row }) => (
        <Link
          href={`/t/${tenant}/config/grammars/${row.original.id}`}
          className={cn('font-medium underline', focusRing)}
        >
          {row.original.messageType}
        </Link>
      ),
    },
    { id: 'title', header: 'Title', cell: ({ row }) => row.original.title ?? '' },
    {
      id: 'editype',
      header: 'Editype',
      cell: ({ row }) => editypeLabel(row.original.editype.toLowerCase()),
    },
    { id: 'version', header: 'Version', cell: ({ row }) => row.original.version },
    { id: 'status', header: 'Status', cell: ({ row }) => row.original.status.toLowerCase() },
    {
      id: 'shared',
      header: 'Shared',
      cell: ({ row }) => (row.original.shared ? 'Shared pack (read-only)' : 'Tenant'),
    },
    {
      id: 'extends',
      header: 'Extends',
      cell: ({ row }) =>
        row.original.extends
          ? `${row.original.extends.messageType} v${row.original.extends.version}`
          : '',
    },
  ];
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Grammars</h1>
        {/* REQ-WEB-011: Developer and Admin only (REQ-WEB-004). */}
        <RoleGate capability="editGrammar">
          <NewGrammar grammars={query.data?.grammars ?? []} />
        </RoleGate>
      </div>
      {query.isError && (
        <p role="alert" className="mt-2">
          Grammars could not be loaded: {query.error.message}
        </p>
      )}
      <div className="mt-4">
        <UrlDataTable
          caption="Grammars"
          columns={columns}
          rows={query.data?.grammars ?? []}
          pageInfo={{ hasNextPage: false }}
          filters={[
            { id: 'editype', label: 'Editype (edifact, x12, xlsx, …)' },
            { id: 'search', label: 'Search' },
          ]}
        />
      </div>
    </>
  );
}
