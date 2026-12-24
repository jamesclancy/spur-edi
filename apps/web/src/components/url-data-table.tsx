'use client';
import { DataTable, type DataTableProps } from '@spur/ui';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { scopedParams, withScopedParams } from '../lib/scoped-params';

/**
 * DataTable bound to the page URL (REQ-WEB-005): sort, filters and cursor changes navigate, so
 * the server component re-renders and fetches that page from the API. With a `prefix`, the
 * table keeps its state under `<prefix>` params, so a second list on the screen pages alone.
 */
export function UrlDataTable<T>({
  prefix,
  ...props
}: Omit<DataTableProps<T>, 'searchParams' | 'onSearchParamsChange'> & { prefix?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const view = prefix ? scopedParams(params, prefix) : new URLSearchParams(params);
  return (
    <DataTable
      {...props}
      searchParams={view}
      onSearchParamsChange={(local) => {
        const next = prefix ? withScopedParams(params, prefix, local) : local;
        router.push(next.size ? `${pathname}?${next}` : pathname);
      }}
    />
  );
}
