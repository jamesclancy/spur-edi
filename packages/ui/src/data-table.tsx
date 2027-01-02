'use client';
import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  type SortingState,
  useReactTable,
} from '@tanstack/react-table';
import { type FormEvent, type ReactNode, useId } from 'react';
import { cn } from './cn.ts';
import { Button, focusRing, Input } from './primitives.tsx';
import { readTableState, writeTableState } from './table-state.ts';

/** What a custom filter control gets: its element id (the label's target), field name and value. */
export interface DataTableFilterField {
  id: string;
  name: string;
  defaultValue: string;
}

/** A URL-backed filter: a select with `options`, a custom control with `render`, else a text input. */
export interface DataTableFilter {
  id: string;
  label: string;
  options?: { value: string; label: string }[];
  /** Renders the control; it must submit its value in a form field named `field.name`. */
  render?: (field: DataTableFilterField) => ReactNode;
}

export interface DataTableProps<T> {
  caption: string;
  // biome-ignore lint/suspicious/noExplicitAny: TanStack column values differ per column; `any` is its documented ColumnDef value type.
  columns: ColumnDef<T, any>[];
  rows: T[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  searchParams: URLSearchParams;
  /** Called with the new params; the page navigates, and the server fetches that page. */
  onSearchParamsChange: (next: URLSearchParams) => void;
  /** URL-backed filters; see {@link DataTableFilter}. */
  filters?: DataTableFilter[];
  /** Controls above the table, such as a create button. */
  toolbar?: ReactNode;
}

/** Server-paginated table whose sort, filters and cursor live in the URL (REQ-WEB-005). */
export function DataTable<T>(props: DataTableProps<T>) {
  const {
    caption,
    columns,
    rows,
    pageInfo,
    searchParams,
    onSearchParamsChange,
    filters = [],
    toolbar,
  } = props;
  const formId = useId();
  const state = readTableState(
    searchParams,
    filters.map((f) => f.id),
  );
  const sorting: SortingState = state.sort ? [state.sort] : [];
  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting },
    manualSorting: true,
    manualFiltering: true,
    manualPagination: true,
    getCoreRowModel: getCoreRowModel(),
    onSortingChange: (updater) => {
      const next = typeof updater === 'function' ? updater(sorting) : updater;
      onSearchParamsChange(writeTableState(searchParams, { sort: next[0] ?? null }));
    },
  });
  const applyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const values = Object.fromEntries(filters.map((f) => [f.id, String(data.get(f.id) ?? '')]));
    onSearchParamsChange(writeTableState(searchParams, { filters: values }));
  };
  return (
    <div className="flex flex-col gap-3">
      {toolbar && <div className="flex flex-wrap gap-2">{toolbar}</div>}
      {filters.length > 0 && (
        <form id={formId} onSubmit={applyFilters} className="flex flex-wrap items-end gap-2">
          {filters.map((f) => (
            <div key={`${f.id}:${state.filters[f.id] ?? ''}`} className="flex flex-col text-sm">
              <label htmlFor={`${formId}-${f.id}`}>{f.label}</label>
              {f.render ? (
                f.render({
                  id: `${formId}-${f.id}`,
                  name: f.id,
                  defaultValue: state.filters[f.id] ?? '',
                })
              ) : f.options ? (
                <select
                  id={`${formId}-${f.id}`}
                  name={f.id}
                  defaultValue={state.filters[f.id] ?? ''}
                  className={cn(
                    'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
                    focusRing,
                  )}
                >
                  <option value="">Any</option>
                  {f.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  id={`${formId}-${f.id}`}
                  name={f.id}
                  defaultValue={state.filters[f.id] ?? ''}
                />
              )}
            </div>
          ))}
          <Button type="submit" variant="secondary">
            Apply filters
          </Button>
        </form>
      )}
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id} className="border-b border-border text-left">
              {group.headers.map((header) => {
                const sorted = header.column.getIsSorted();
                const label = flexRender(header.column.columnDef.header, header.getContext());
                return (
                  <th
                    key={header.id}
                    scope="col"
                    className="px-2 py-1.5 font-medium"
                    aria-sort={
                      sorted ? (sorted === 'desc' ? 'descending' : 'ascending') : undefined
                    }
                  >
                    {header.column.getCanSort() ? (
                      <button
                        type="button"
                        className={cn('inline-flex gap-1 rounded', focusRing)}
                        onClick={header.column.getToggleSortingHandler()}
                      >
                        {label}
                        <span aria-hidden>
                          {sorted === 'asc' ? '▲' : sorted === 'desc' ? '▼' : ''}
                        </span>
                      </button>
                    ) : (
                      label
                    )}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.id} className="border-b border-border">
              {row.getVisibleCells().map((cell) => (
                <td key={cell.id} className="px-2 py-1.5">
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="px-2 py-6 text-center text-fg-muted">
                No results
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <nav aria-label={`${caption} pages`} className="flex gap-2">
        <Button
          variant="secondary"
          disabled={!state.after}
          onClick={() => onSearchParamsChange(writeTableState(searchParams, {}))}
        >
          First page
        </Button>
        <Button
          variant="secondary"
          disabled={!pageInfo.hasNextPage || !pageInfo.endCursor}
          onClick={() =>
            onSearchParamsChange(
              writeTableState(searchParams, { after: pageInfo.endCursor ?? null }),
            )
          }
        >
          Next page
        </Button>
      </nav>
    </div>
  );
}
