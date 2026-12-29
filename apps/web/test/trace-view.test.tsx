// @vitest-environment happy-dom
import { type Role, RoleProvider } from '@spur/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventTimeline } from '../src/components/trace/event-timeline.tsx';
import { LineageList } from '../src/components/trace/lineage-list.tsx';
import { NodeDetails } from '../src/components/trace/node-details.tsx';
import { supersededBranches, visibleLineage } from '../src/lib/trace.ts';
import { MOCK_TRACE, node } from './trace-fixture.ts';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(cleanup);

function withRole(role: Role, ui: React.ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <RoleProvider value={role}>{ui}</RoleProvider>
    </QueryClientProvider>
  );
}

describe('WP-508 AC3 timeline component', () => {
  it('REQ-WEB-008 AC3 timeline renders every event in time order with Time and filters by node and level', async () => {
    const user = userEvent.setup();
    render(<EventTimeline nodes={MOCK_TRACE.nodes} />);
    const entries = () => screen.getAllByTestId('timeline-entry');
    expect(entries()).toHaveLength(7);
    expect(entries()[0]?.querySelector('time')?.getAttribute('title')).toBe(
      '2026-12-21 08:01:00 UTC',
    );
    expect(entries().map((e) => e.getAttribute('data-node-id'))).toEqual([
      'in-file',
      'doc-old',
      'doc-old-out',
      'in-file',
      'doc',
      'doc-out',
      'out-file',
    ]);
    await user.selectOptions(screen.getByLabelText('Level'), 'ERROR');
    expect(entries()).toHaveLength(1);
    expect(entries()[0]?.textContent).toContain('SCRIPT_ERROR');
    await user.selectOptions(screen.getByLabelText('Level'), '');
    await user.selectOptions(screen.getByLabelText('Node'), 'in-file');
    expect(entries().map((e) => e.textContent)).toEqual([
      expect.stringContaining('Received'),
      expect.stringContaining('Reprocessed'),
    ]);
    expect(screen.getByText('2 of 7 events')).toBeTruthy();
  });
});

describe('WP-508 AC4 and AC6 lineage list', () => {
  function renderList(collapsed: Set<string> = new Set()) {
    const onSelect = vi.fn();
    const onToggleBranch = vi.fn();
    render(
      <LineageList
        tenant="acme"
        currentId="doc"
        selectedId={null}
        visible={visibleLineage(MOCK_TRACE, collapsed)}
        branches={supersededBranches(MOCK_TRACE)}
        onSelect={onSelect}
        onToggleBranch={onToggleBranch}
      />,
    );
    return { onSelect, onToggleBranch };
  }

  it('REQ-WEB-007 AC6 trace list view keyboard navigation reaches and selects every node', async () => {
    const user = userEvent.setup();
    const { onSelect } = renderList();
    const reached = new Set<string>();
    for (let i = 0; i < 30; i++) {
      await user.tab();
      const id = document.activeElement?.closest('li')?.getAttribute('data-node-id');
      if (id && document.activeElement?.getAttribute('aria-pressed') !== null) {
        reached.add(id);
        if (id === 'out-file') await user.keyboard('{Enter}');
      }
    }
    expect([...reached].sort()).toEqual(MOCK_TRACE.nodes.map((n) => n.id).sort());
    expect(onSelect).toHaveBeenCalledWith('out-file');
    // Every node but the current one has an Open link to its own trace.
    const open = screen.getAllByRole('link', { name: /^Open trace of/ });
    expect(open).toHaveLength(MOCK_TRACE.nodes.length - 1);
    expect(open.map((a) => a.getAttribute('href'))).toContain('/t/acme/trace/out-file');
    expect(document.querySelector('button[aria-current="true"]')?.textContent).toContain(
      'Inbound document',
    );
  });

  it('AC4 the list draws a superseded branch distinctly and collapses and expands it', async () => {
    const user = userEvent.setup();
    const { onToggleBranch } = renderList();
    const old = document.querySelector('li[data-node-id="doc-old"]');
    expect(old?.className).toContain('border-dashed');
    expect(within(old as HTMLElement).getByText('Superseded')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Collapse branch' }));
    expect(onToggleBranch).toHaveBeenCalledWith('doc-old');
    cleanup();
    const second = renderList(new Set(['doc-old']));
    expect(document.querySelector('li[data-node-id="doc-old"]')).toBeNull();
    expect(screen.getByText(/Superseded branch: 2 artifacts hidden/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Expand branch' }));
    expect(second.onToggleBranch).toHaveBeenCalledWith('doc-old');
  });
});

describe('WP-508 AC2 and AC5 node details', () => {
  const failed = node('doc-x', {
    kind: 'DOCUMENT',
    direction: 'IN',
    stage: 'PARSED',
    status: 'ERROR',
    route: { id: 'r1', code: 'ORD', name: 'Orders' },
    error: {
      code: 'PARSE_ERROR',
      message: 'Segment UNH missing',
      severity: 'ERROR',
      retryable: false,
      help: 'Check the sender',
    },
  });

  it('AC2 details show the artifact metadata, the error with code, message and help, and an Open link', () => {
    render(withRole('ADMIN', <NodeDetails node={failed} currentId="in-file" />));
    const details = screen.getByTestId('node-details');
    expect(within(details).getByText('PARSE_ERROR')).toBeTruthy();
    expect(within(details).getByText('Segment UNH missing')).toBeTruthy();
    expect(within(details).getByText('Check the sender')).toBeTruthy();
    expect(within(details).getByText('doc-x')).toBeTruthy();
    expect(
      within(details)
        .getByRole('link', { name: 'Open trace of this artifact' })
        .getAttribute('href'),
    ).toBe('/t//trace/doc-x');
    expect(within(details).getByRole('link', { name: 'Orders (ORD)' }).getAttribute('href')).toBe(
      '/t//config/routes/r1',
    );
  });

  it('REQ-WEB-004 AC5 WP-842 AC10 download, view and tree controls are hidden for viewers', () => {
    render(withRole('VIEWER', <NodeDetails node={failed} currentId="in-file" />));
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'View payload' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show tree' })).toBeNull();
  });

  it('WP-520 AC4 REQ-API-011 REQ-WEB-004 CR-020 a viewer gets per-item config links, the mapping version with ?version=<n>', () => {
    const translated = node('doc-t', {
      kind: 'DOCUMENT',
      direction: 'OUT',
      stage: 'TRANSLATED',
      status: 'OK',
      fromPartner: { id: 'p 1', code: 'ACME', name: 'Acme Corp' },
      toPartner: { id: 'p2', code: 'GLOBEX', name: 'Globex Buyer' },
      route: { id: 'r1', code: 'ORD', name: 'Orders' },
      channel: { id: 'c1', code: 'SFTP-IN', name: 'SFTP inbox' },
      mappingVersion: {
        id: 'mv1',
        version: 3,
        status: 'PUBLISHED',
        mapping: { id: 'm1', name: 'ORDERS to 850' },
      },
    });
    render(withRole('VIEWER', <NodeDetails node={translated} currentId="doc-t" />));
    const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href');
    expect(href('Acme Corp (ACME)')).toBe('/t//config/partners/p%201');
    expect(href('Globex Buyer (GLOBEX)')).toBe('/t//config/partners/p2');
    expect(href('Orders (ORD)')).toBe('/t//config/routes/r1');
    expect(href('SFTP inbox (SFTP-IN)')).toBe('/t//config/channels/c1');
    expect(href('ORDERS to 850 version 3 (published)')).toBe('/t//config/mappings/m1?version=3');
  });

  it('REQ-WEB-004 AC5 download and tree controls are shown for operators', () => {
    render(withRole('OPERATOR', <NodeDetails node={failed} currentId="in-file" />));
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show tree' })).toBeTruthy();
  });

  it('REQ-WEB-017 WP-842 AC1 AC10 View payload opens the viewer under the facts, resolving downloadUrl once', async () => {
    const user = userEvent.setup();
    const ops: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        if (url !== '/api/graphql') return new Response("UNB+UNOA:3+S+R'UNH+1+ORDERS:D:96A:UN'");
        const { operationName, variables } = JSON.parse(init?.body ?? '{}');
        ops.push(operationName);
        const downloadUrl = `https://store.test/${variables.id}`;
        return Response.json({ data: { artifact: { id: variables.id, downloadUrl } } });
      }),
    );
    const file = MOCK_TRACE.nodes[0];
    render(withRole('OPERATOR', file ? <NodeDetails node={file} currentId="in-file" /> : null));
    await user.click(screen.getByRole('button', { name: 'View payload' }));
    const viewer = await screen.findByTestId('payload-viewer');
    expect(await within(viewer).findByText("UNB+UNOA:3+S+R'UNH+1+ORDERS:D:96A:UN'")).toBeTruthy();
    expect(ops).toEqual(['ArtifactDownload']);
    await user.click(within(viewer).getByRole('button', { name: 'Format' }));
    expect(within(viewer).getByTestId('payload-text').textContent).toBe(
      "UNB+UNOA:3+S+R'\n  UNH+1+ORDERS:D:96A:UN'",
    );
    await user.click(screen.getByRole('button', { name: 'Hide payload' }));
    expect(screen.queryByTestId('payload-viewer')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('REQ-WEB-004 AC5 files get download but no tree view', () => {
    const file = MOCK_TRACE.nodes[0];
    render(withRole('OPERATOR', file ? <NodeDetails node={file} currentId="in-file" /> : null));
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show tree' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open trace of this artifact' })).toBeNull();
  });
});
