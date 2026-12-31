// @vitest-environment happy-dom
// WP-823: archive and restore on the screens that load with React Query (the grammar editor and
// the mapping studio). They have no server page to refresh, so the controls refetch instead of
// calling the router; the router here has no `refresh` at all.
import type { Role } from '@spur/ui';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrammarEditor } from '../src/components/grammars/grammar-editor';
import { MappingStudio } from '../src/components/mappings/mapping-studio';
import { TenantProviders } from '../src/components/providers';
import {
  jsonOrderGrammar,
  OVERLAY_ID,
  overlayGrammar,
  PACK_ID,
  packGrammar,
  SECTION_10_MAPPING,
} from './fixtures/grammars';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
// No `refresh`: a call to the router after archiving would throw.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
// Monaco needs a real browser; a textarea stands in for it.
vi.mock('next/dynamic', () => ({
  default: () =>
    function EditorStub(props: {
      value: string;
      onChange: (v: string) => void;
      readOnly: boolean;
      label: string;
    }) {
      return (
        <textarea
          aria-label={props.label}
          value={props.value}
          readOnly={props.readOnly}
          onChange={(e) => props.onChange(e.target.value)}
        />
      );
    },
}));

const MAPPING_ID = '018f0000-0000-7000-8000-00000000b001';
const draft = {
  id: 'v1',
  version: 1,
  status: 'DRAFT',
  source: SECTION_10_MAPPING,
  notes: null,
  createdAt: '2026-12-01T10:00:00Z',
  createdBy: null,
};
const mapping = {
  id: MAPPING_ID,
  code: 'ACME-ORDER-JSON',
  name: 'Purchase order to Acme JSON',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS_D96A',
  toEditype: 'JSON',
  toMessageType: 'acme_order_v1',
  currentVersion: null,
  draft,
  versions: [draft],
  testCases: [],
};

type Op = { operationName: string; variables: Record<string, unknown> };
let calls: Op[] = [];
/** Archived state per id, flipped by the archive and restore mutations. */
let archived: Record<string, string | null> = {};

beforeEach(() => {
  calls = [];
  archived = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Op;
      calls.push(body);
      const id = String(body.variables.id);
      const data = ((): unknown => {
        switch (body.operationName) {
          case 'GrammarEditor': {
            const grammar = (id === PACK_ID ? packGrammar : overlayGrammar) as Record<
              string,
              unknown
            >;
            return { grammar: { ...grammar, archivedAt: archived[id] ?? null } };
          }
          case 'MappingStudio':
            return { mapping: { ...mapping, archivedAt: archived[id] ?? null } };
          case 'MappingGrammars':
            return { from: [packGrammar], to: [jsonOrderGrammar] };
          case 'ReferenceCodeLists':
            return { codeLists: [] };
          case 'ConfigUsages':
            return { usages: [] };
          case 'ArchiveConfigItem':
            archived[id] = '2026-12-29T10:00:00Z';
            return {
              archiveConfigItem: {
                kind: body.variables.kind,
                id,
                archivedAt: archived[id],
                errors: [],
                usages: [],
              },
            };
          case 'RestoreConfigItem':
            archived[id] = null;
            return {
              restoreConfigItem: { kind: body.variables.kind, id, archivedAt: null, errors: [] },
            };
          default:
            return {};
        }
      })();
      return new Response(JSON.stringify({ data }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderAs(role: Role, ui: ReactElement) {
  return render(
    <TenantProviders tenant="acme" role={role}>
      {ui}
    </TenantProviders>,
  );
}

const loads = (op: string) => calls.filter((c) => c.operationName === op).length;

/** Archive through the where-used dialog, then restore; each must refetch the screen's query. */
async function archiveThenRestore(label: string, loadOp: string) {
  const user = userEvent.setup();
  const heading = await screen.findByRole('heading', { level: 1 });
  expect(within(heading).queryByText('Archived')).toBeNull();
  const before = loads(loadOp);

  await user.click(screen.getByRole('button', { name: `Archive ${label}` }));
  const dialog = await screen.findByRole('dialog', { name: `Archive ${label}` });
  await within(dialog).findByText('Nothing refers to it.');
  await user.click(within(dialog).getByRole('button', { name: `Archive ${label}` }));
  await screen.findByRole('button', { name: `Restore ${label}` });
  expect(loads(loadOp)).toBeGreaterThan(before);
  expect(within(screen.getByRole('heading', { level: 1 })).getByText('Archived')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();

  const afterArchive = loads(loadOp);
  await user.click(screen.getByRole('button', { name: `Restore ${label}` }));
  await screen.findByRole('button', { name: `Archive ${label}` });
  expect(loads(loadOp)).toBeGreaterThan(afterArchive);
  expect(within(screen.getByRole('heading', { level: 1 })).queryByText('Archived')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
}

describe('WP-823 archive controls on query screens (REQ-WEB-014)', () => {
  it('REQ-WEB-014 the grammar editor archives and restores by refetching, without the router', async () => {
    renderAs('DEVELOPER', <GrammarEditor id={OVERLAY_ID} />);
    await archiveThenRestore('ORDERS_GLOBEX v2', 'GrammarEditor');
    expect(calls.map((c) => c.operationName)).toEqual(
      expect.arrayContaining(['ArchiveConfigItem', 'RestoreConfigItem']),
    );
  });

  it('REQ-WEB-014 the mapping studio archives and restores by refetching, without the router', async () => {
    renderAs('DEVELOPER', <MappingStudio id={MAPPING_ID} />);
    await archiveThenRestore('ACME-ORDER-JSON', 'MappingStudio');
  });

  it('REQ-WEB-014 a shared grammar pack shows no archive or restore controls', async () => {
    renderAs('ADMIN', <GrammarEditor id={PACK_ID} />);
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: /^Archive / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Restore / })).toBeNull();
  });
});
