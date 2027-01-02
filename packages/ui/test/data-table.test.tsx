import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable } from '../src/data-table.tsx';
import { readTableState, writeTableState } from '../src/table-state.ts';

afterEach(cleanup);

interface Row {
  id: string;
  name: string;
}
const columns = [
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'id', header: 'Id', enableSorting: false },
];
const rows: Row[] = [
  { id: 'p1', name: 'Acme' },
  { id: 'p2', name: 'Globex' },
];
const filters = [{ id: 'search', label: 'Search' }];

function renderTable(query: string, onChange = vi.fn(), hasNextPage = true) {
  render(
    <DataTable<Row>
      caption="Partners"
      columns={columns}
      rows={rows}
      pageInfo={{ hasNextPage, endCursor: 'cursor-2' }}
      searchParams={new URLSearchParams(query)}
      onSearchParamsChange={onChange}
      filters={filters}
    />,
  );
  return onChange;
}

const last = (fn: ReturnType<typeof vi.fn>) => String(fn.mock.lastCall?.[0]);

describe('REQ-WEB-005 DataTable URL state', () => {
  it('REQ-WEB-005 reloading the URL restores sort, filters and cursor', () => {
    const state = readTableState(new URLSearchParams('sort=-name&search=ac&after=c1&x=1'), [
      'search',
    ]);
    expect(state).toEqual({
      sort: { id: 'name', desc: true },
      filters: { search: 'ac' },
      after: 'c1',
    });
    renderTable('sort=-name&search=ac&after=c1');
    expect(screen.getByRole('columnheader', { name: /Name/ }).getAttribute('aria-sort')).toBe(
      'descending',
    );
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Search' }).value).toBe('ac');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'First page' }).disabled).toBe(
      false,
    );
    expect(screen.getAllByRole('row')).toHaveLength(3);
  });

  it('REQ-WEB-005 next page puts the server cursor in the URL and keeps the view', async () => {
    const onChange = renderTable('sort=name&search=ac');
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(last(onChange)).toBe('sort=name&search=ac&after=cursor-2');
  });

  it('REQ-WEB-005 next page is disabled on the last page', () => {
    renderTable('', vi.fn(), false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next page' }).disabled).toBe(
      true,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'First page' }).disabled).toBe(
      true,
    );
  });

  it('REQ-WEB-005 sorting and filtering write the URL and return to the first page', async () => {
    const onChange = renderTable('after=c1');
    await userEvent.click(screen.getByRole('button', { name: /Name/ }));
    expect(last(onChange)).toBe('sort=name');
    await userEvent.type(screen.getByRole('textbox', { name: 'Search' }), 'glo');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(last(onChange)).toBe('search=glo');
    await userEvent.click(screen.getByRole('button', { name: 'First page' }));
    expect(last(onChange)).toBe('');
  });

  it('REQ-WEB-005 an empty filter or sort is removed from the URL', () => {
    const next = writeTableState(new URLSearchParams('sort=name&search=a'), {
      sort: null,
      filters: { search: '' },
    });
    expect(next.toString()).toBe('');
  });

  it('REQ-WEB-005 a filter with options is a select whose choice goes in the URL', async () => {
    const onChange = vi.fn();
    render(
      <DataTable<Row>
        caption="Partners"
        columns={columns}
        rows={rows}
        pageInfo={{ hasNextPage: false }}
        searchParams={new URLSearchParams('active=true')}
        onSearchParamsChange={onChange}
        filters={[
          {
            id: 'active',
            label: 'Active',
            options: [
              { value: 'true', label: 'Active' },
              { value: 'false', label: 'Inactive' },
            ],
          },
        ]}
        toolbar={<button type="button">New partner</button>}
      />,
    );
    expect(screen.getByRole('button', { name: 'New partner' })).toBeDefined();
    const select = screen.getByRole('combobox', { name: 'Active' }) as HTMLSelectElement;
    expect(select.value).toBe('true');
    await userEvent.selectOptions(select, 'false');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(last(onChange)).toBe('active=false');
  });

  it('WP-856 REQ-WEB-005 a filter with render gets its id, name and URL value, and submits its field', async () => {
    const onChange = vi.fn();
    const seen: unknown[] = [];
    render(
      <DataTable<Row>
        caption="Partners"
        columns={columns}
        rows={rows}
        pageInfo={{ hasNextPage: false }}
        searchParams={new URLSearchParams('partnerId=p1')}
        onSearchParamsChange={onChange}
        filters={[
          {
            id: 'partnerId',
            label: 'Partner',
            render: (field) => {
              seen.push({ name: field.name, defaultValue: field.defaultValue });
              return (
                <>
                  <input id={field.id} aria-label="ignored" defaultValue="Globex" />
                  <input type="hidden" name={field.name} value="p2" />
                </>
              );
            },
          },
        ]}
      />,
    );
    expect(seen.at(-1)).toEqual({ name: 'partnerId', defaultValue: 'p1' });
    expect(screen.getByLabelText('Partner').getAttribute('aria-label')).toBe('ignored');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(last(onChange)).toBe('partnerId=p2');
  });

  it('REQ-WEB-005 an empty page says so', () => {
    render(
      <DataTable<Row>
        caption="Partners"
        columns={columns}
        rows={[]}
        pageInfo={{ hasNextPage: false }}
        searchParams={new URLSearchParams()}
        onSearchParamsChange={vi.fn()}
      />,
    );
    expect(screen.getByText('No results')).toBeDefined();
  });
});
