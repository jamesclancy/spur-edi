'use client';
import { DataTable, type DataTableProps } from '@spur/ui';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/**
 * DataTable bound to the page URL (REQ-WEB-005): sort, filters and cursor changes navigate, so
 * the server component re-renders and fetches that page from the API.
 */
export function UrlDataTable<T>(
  props: Omit<DataTableProps<T>, 'searchParams' | 'onSearchParamsChange'>,
) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  return (
    <DataTable
      {...props}
      searchParams={new URLSearchParams(params)}
      onSearchParamsChange={(next) => router.push(next.size ? `${pathname}?${next}` : pathname)}
    />
  );
}
