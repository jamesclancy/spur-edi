// @vitest-environment happy-dom
// WP-511 studio screen with explicit roles (the mock API always runs as an admin): save then test
// (AC3), failing and error cases (AC4), the publish dialog for developers and admins (AC5), and
// read-only roles (AC10).
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MappingStudio } from '../src/components/mappings/mapping-studio';
import { TenantProviders } from '../src/components/providers';
import { jsonOrderGrammar, packGrammar, SECTION_10_MAPPING } from './fixtures/grammars';

// Monaco needs a real browser; a textarea stands in for it (the e2e specs use the real editor).
vi.mock('next/dynamic', () => ({
  default: () =>
    function EditorStub(props: {
      value: string;
      onChange: (v: string) => void;
      readOnly: boolean;
      label: string;
      markers: unknown[];
      goTo: { line: number } | null;
    }) {
      return (
        <textarea
          aria-label={props.label}
          value={props.value}
          readOnly={props.readOnly}
          data-markers={JSON.stringify(props.markers)}
          data-goto={props.goTo?.line ?? ''}
          onChange={(e) => props.onChange(e.target.value)}
        />
      );
    },
}));

const MAPPING_ID = '018f0000-0000-7000-8000-00000000b001';
const version = (n: number, status: string, source: string) => ({
  id: `v${n}`,
  version: n,
  status,
  source,
  notes: null,
  createdAt: '2026-12-01T10:00:00Z',
  createdBy: null,
});
const PUBLISHED_SOURCE = SECTION_10_MAPPING.replace("'1082'", "'1229'");
const mapping = {
  id: MAPPING_ID,
  code: 'ACME-ORDER-JSON',
  name: 'Purchase order to Acme JSON',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS_D96A',
  toEditype: 'JSON',
  toMessageType: 'acme_order_v1',
  currentVersion: version(1, 'PUBLISHED', PUBLISHED_SOURCE),
  draft: version(2, 'DRAFT', SECTION_10_MAPPING),
  versions: [],
  testCases: [
    { id: 'c-pass', name: 'Two-line order' },
    { id: 'c-fail', name: 'Unit codes' },
    { id: 'c-err', name: 'Unknown partner' },
  ],
};
const result = (id: string, name: string, over: Record<string, unknown>) => ({
  testCase: { id, name },
  passed: false,
  diff: null,
  output: null,
  error: null,
  ...over,
});
const FAILING_REPORT = {
  passed: 1,
  failed: 2,
  cases: [
    result('c-pass', 'Two-line order', {
      passed: true,
      output: { header: { orderNumber: 'PO-1' } },
    }),
    result('c-fail', 'Unit codes', { diff: '@@ lines/line[1]/unit @@\n-PCE\n+EA', output: {} }),
    result('c-err', 'Unknown partner', {
      error: { code: 'MAPPING_ERROR', message: 'boom', file: 'mapping.ts', line: 12, column: 23 },
    }),
  ],
};
const PASSING_REPORT = { passed: 1, failed: 0, cases: [FAILING_REPORT.cases[0]] };

type Op = { operationName: string; variables: Record<string, unknown> };
let calls: Op[] = [];
let saveErrors: { field: string[] | null; code: string; message: string }[] = [];
let report: unknown = FAILING_REPORT;

beforeEach(() => {
  calls = [];
  saveErrors = [];
  report = FAILING_REPORT;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Op;
      calls.push(body);
      const data = ((): unknown => {
        switch (body.operationName) {
          case 'MappingStudio':
            return { mapping };
          case 'MappingGrammars':
            return { from: [packGrammar], to: [jsonOrderGrammar] };
          case 'ReferenceCodeLists':
            return { codeLists: [] };
          case 'SaveMappingDraft':
            return {
              saveMappingDraft: {
                mapping: saveErrors.length
                  ? null
                  : { id: MAPPING_ID, draft: mapping.draft, versions: [mapping.draft] },
                errors: saveErrors,
              },
            };
          case 'TestMapping':
            return { testMapping: report };
          case 'PublishMapping':
            return {
              publishMapping: {
                mapping: {
                  id: MAPPING_ID,
                  currentVersion: { ...mapping.draft, status: 'PUBLISHED' },
                  draft: null,
                  versions: [{ ...mapping.draft, status: 'PUBLISHED' }],
                },
                errors: [],
              },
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

async function renderStudio(role: Role = 'DEVELOPER') {
  render(
    <TenantProviders tenant="acme" role={role}>
      <MappingStudio id={MAPPING_ID} />
    </TenantProviders>,
  );
  await screen.findByRole('heading', { level: 1, name: mapping.name });
}

const ops = () =>
  calls.map((c) => c.operationName).filter((n) => !/Grammars|CodeList|Studio/.test(n));
const editor = () =>
  screen.getByRole('textbox', { name: /Mapping ACME-ORDER-JSON source/, hidden: true });
const markers = () =>
  JSON.parse(editor().getAttribute('data-markers') ?? '[]') as {
    startLine: number;
    startColumn: number;
    message: string;
  }[];

describe('WP-511 save and test (AC3)', () => {
  it('REQ-SCR-001 saving calls saveMappingDraft and then testMapping(draft: true)', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('Tests ran: 1 passed, 2 failed.');
    expect(ops()).toEqual(['SaveMappingDraft', 'TestMapping']);
    const save = calls.find((c) => c.operationName === 'SaveMappingDraft');
    expect(save?.variables.input).toMatchObject({
      mappingId: MAPPING_ID,
      source: SECTION_10_MAPPING,
    });
    expect(calls.find((c) => c.operationName === 'TestMapping')?.variables).toEqual({
      mappingId: MAPPING_ID,
      draft: true,
    });
  });

  it('REQ-SCR-001 a compile UserError becomes a marker at its line and column, and no test runs', async () => {
    saveErrors = [
      {
        field: ['input', 'source', '8', '5'],
        code: 'MAPPING_ERROR',
        message: 'Import not allowed',
      },
    ];
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('MAPPING_ERROR: Import not allowed');
    expect(markers()).toEqual([
      expect.objectContaining({
        startLine: 8,
        startColumn: 5,
        message: 'MAPPING_ERROR: Import not allowed',
      }),
    ]);
    expect(ops()).toEqual(['SaveMappingDraft']);
  });
});

describe('WP-511 failing and error cases (AC4)', () => {
  it('REQ-SCR-011 a failing case shows its structural diff', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Run tests' }));
    await user.click(await screen.findByRole('button', { name: 'Unit codes (failed)' }));
    const diff = screen.getByRole('region', {
      name: 'Structural diff against the expected output',
    });
    expect(diff.textContent).toContain('-PCE');
    expect(diff.textContent).toContain('+EA');
    await user.click(screen.getByRole('button', { name: 'Output' }));
    expect(screen.getByRole('region', { name: 'Produced output' })).toBeTruthy();
  });

  it('REQ-SCR-008 a case with a ScriptError highlights its TypeScript line', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Run tests' }));
    expect(await screen.findByRole('button', { name: 'Two-line order (passed)' })).toBeTruthy();
    expect(markers()).toEqual([
      expect.objectContaining({
        startLine: 12,
        startColumn: 23,
        message: 'Unknown partner: MAPPING_ERROR: boom',
      }),
    ]);
    await user.click(screen.getByRole('button', { name: 'Unknown partner (error)' }));
    expect(screen.getByText('Unknown partner raised MAPPING_ERROR: boom')).toBeTruthy();
    expect(editor().getAttribute('data-goto')).toBe('12');
    expect(screen.getByRole('button', { name: 'Go to line 12, column 23' })).toBeTruthy();
  });
});

describe('WP-511 publish dialog (AC5)', () => {
  it('REQ-SCR-011 the dialog shows the diff from the published version', async () => {
    report = PASSING_REPORT;
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog', { name: `Publish ${mapping.name} v2?` });
    const diff = within(dialog).getByRole('region', { name: 'Diff from the published version' });
    expect(diff.querySelector('del')?.textContent).toContain("'1229'");
    expect(diff.querySelector('ins')?.textContent).toContain("'1082'");
    await within(dialog).findByText('All 1 test cases pass.');
    await user.type(within(dialog).getByLabelText('Release notes'), 'Line numbers');
    await user.click(within(dialog).getByRole('button', { name: 'Publish version 2' }));
    await screen.findByText('Published version 2.');
    expect(calls.find((c) => c.operationName === 'PublishMapping')?.variables).toEqual({
      mappingId: MAPPING_ID,
      notes: 'Line numbers',
      overrideReason: null,
    });
  });

  it('REQ-SCR-011 publish disabled while a case fails, for a developer', async () => {
    const user = userEvent.setup();
    await renderStudio('DEVELOPER');
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/2 of 3 test cases fail/);
    expect(within(dialog).queryByLabelText(/Override reason/)).toBeNull();
    expect(
      within(dialog).getByRole('button', { name: 'Publish version 2' }).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('REQ-SCR-011 an admin publishes a failing draft with a non-empty override reason', async () => {
    const user = userEvent.setup();
    await renderStudio('ADMIN');
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/2 of 3 test cases fail/);
    const publish = within(dialog).getByRole('button', { name: 'Publish version 2' });
    expect(publish.hasAttribute('disabled')).toBe(true);
    await user.type(within(dialog).getByLabelText('Override reason (required)'), '   ');
    expect(publish.hasAttribute('disabled')).toBe(true);
    await user.type(
      within(dialog).getByLabelText('Override reason (required)'),
      'Partner fix due Monday',
    );
    await user.click(publish);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.find((c) => c.operationName === 'PublishMapping')?.variables).toEqual({
      mappingId: MAPPING_ID,
      notes: null,
      overrideReason: 'Partner fix due Monday',
    });
  });
});

describe('WP-511 read-only roles (AC10)', () => {
  for (const role of ['OPERATOR', 'VIEWER'] as const) {
    it(`REQ-WEB-004 ${role} sees the studio read-only without save, run or publish`, async () => {
      await renderStudio(role);
      expect(screen.getByText('Your role can view this mapping but not edit it.')).toBeTruthy();
      for (const name of ['Save draft', 'Run tests', 'Publish']) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(editor().hasAttribute('readonly')).toBe(true);
      expect(editor().getAttribute('aria-label')).toContain('(read-only)');
    });
  }
});
