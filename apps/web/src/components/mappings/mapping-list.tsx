'use client';
import { cn, focusRing, useCan } from '@spur/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import type { MappingListQuery as MappingListResult } from '../../gql/graphql';
import { showArchived } from '../../lib/archive';
import { MappingListQuery } from '../../lib/mappings/documents';
import { clientQuery } from '../client-graphql';
import { ArchivedBadge, QueryArchiveActions, ShowArchivedToggle } from '../config/archive-controls';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { NewMapping } from './new-mapping';

type Row = MappingListResult['mappings'][number];

const messageType = (editype: string, type: string) => `${editype.toLowerCase()} ${type}`;

/** Mappings with their from and to message types, published version and draft (WP-511). */
export function MappingList() {
  const tenant = useTenant();
  const canEdit = useCan('editMapping');
  const params = useSearchParams();
  const search = params.get('search')?.trim() || undefined;
  const includeArchived = showArchived(params);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['mappings', tenant, search ?? null, includeArchived],
    queryFn: () => clientQuery(MappingListQuery, tenant, { search, includeArchived }),
  });
  const refetch = () => queryClient.invalidateQueries({ queryKey: ['mappings', tenant] });
  const columns: ColumnDef<Row, unknown>[] = [
    {
      id: 'code',
      header: 'Mapping',
      cell: ({ row }) => (
        <>
          <Link
            href={`/t/${tenant}/config/mappings/${row.original.id}`}
            className={cn('font-medium underline', focusRing)}
          >
            {row.original.code}
          </Link>
          <ArchivedBadge archivedAt={row.original.archivedAt} />
        </>
      ),
    },
    { id: 'name', header: 'Name', cell: ({ row }) => row.original.name },
    {
      id: 'from',
      header: 'From',
      cell: ({ row }) => messageType(row.original.fromEditype, row.original.fromMessageType),
    },
    {
      id: 'to',
      header: 'To',
      cell: ({ row }) => messageType(row.original.toEditype, row.original.toMessageType),
    },
    {
      id: 'version',
      header: 'Published',
      cell: ({ row }) =>
        row.original.currentVersion ? `v${row.original.currentVersion.version}` : 'not published',
    },
    {
      id: 'draft',
      header: 'Draft',
      cell: ({ row }) => (row.original.draft ? `v${row.original.draft.version}` : 'none'),
    },
    {
      id: 'actions',
      header: 'Actions',
      cell: ({ row }) => (
        <QueryArchiveActions
          kind="MAPPING"
          id={row.original.id}
          label={row.original.code}
          archivedAt={row.original.archivedAt}
          onChanged={refetch}
        />
      ),
    },
  ];
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Mappings</h1>
        {canEdit && <NewMapping />}
      </div>
      {query.isError && (
        <p role="alert" className="mt-2">
          Mappings could not be loaded: {query.error.message}
        </p>
      )}
      <div className="mt-4">
        <UrlDataTable
          caption="Mappings"
          columns={columns}
          rows={query.data?.mappings ?? []}
          pageInfo={{ hasNextPage: false }}
          filters={[{ id: 'search', label: 'Search' }]}
          toolbar={<ShowArchivedToggle />}
        />
      </div>
    </>
  );
}
