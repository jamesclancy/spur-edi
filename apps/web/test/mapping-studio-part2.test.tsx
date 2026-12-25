// @vitest-environment happy-dom
// WP-528 studio screens with explicit roles (the mock API always runs as an admin): input and
// output trees with grammar hints (AC1, AC6), history (AC2), adding test cases (AC3), usage
// warnings (AC4), `?line` and `?version` links (AC5), "New mapping" (AC7) and roles (AC8).
import type { Role } from '@spur/ui';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MappingList } from '../src/components/mappings/mapping-list';
import { MappingStudio } from '../src/components/mappings/mapping-studio';
import { NewMapping } from '../src/components/mappings/new-mapping';
import { TenantProviders } from '../src/components/providers';
import type { StudioLink } from '../src/lib/mappings/links';
import {
  jsonOrderGrammar,
  OVERLAY_ID,
  overlayGrammar,
  SECTION_10_MAPPING,
} from './fixtures/grammars';
import { nameContainsText } from './fixtures/label-in-name';

vi.mock('next/dynamic', () => ({
  default: () =>
    function EditorStub(props: {
      value: string;
      onChange: (v: string) => void;
      readOnly: boolean;
      label: string;
      goTo: { line: number } | null;
    }) {
      return (
        <textarea
          aria-label={props.label}
          value={props.value}
          readOnly={props.readOnly}
          data-goto={props.goTo?.line ?? ''}
          onChange={(e) => props.onChange(e.target.value)}
        />
      );
    },
}));

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/t/acme/config/mappings',
}));

const MAPPING_ID = '018f0000-0000-7000-8000-00000000b001';
const developer: Role = 'DEVELOPER';
const PUBLISHED_SOURCE = SECTION_10_MAPPING.replace("'1082'", "'1229'");
const user1 = { id: 'u1', name: 'Dana Developer', email: 'dana@acme.test' };
const version = (n: number, status: string, source: string, notes: string | null) => ({
  id: `v${n}`,
  version: n,
  status,
  source,
  notes,
  createdAt: `2026-12-0${n}T10:00:00Z`,
  createdBy: user1,
});
const mapping = {
  id: MAPPING_ID,
  code: 'GLOBEX-ORDER-JSON',
  name: 'Globex order to Acme JSON',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS_GLOBEX',
  toEditype: 'JSON',
  toMessageType: 'acme_order_v1',
  currentVersion: version(1, 'PUBLISHED', PUBLISHED_SOURCE, 'First release'),
  draft: version(2, 'DRAFT', SECTION_10_MAPPING, null),
  versions: [
    version(1, 'PUBLISHED', PUBLISHED_SOURCE, 'First release'),
    version(2, 'DRAFT', SECTION_10_MAPPING, null),
  ],
  testCases: [
    { id: 'c-pass', name: 'Two-line order', ctxFixture: { partner: 'GLOBEX' } },
    { id: 'c-fail', name: 'Unit codes', ctxFixture: {} },
  ],
};
const INPUT_URL = 'https://payloads.mock.invalid/in?expires=x';
const EXPECTED_URL = 'https://payloads.mock.invalid/expected?expires=x';
const INPUT_TREE = {
  rec: 'UNH',
  f: { '0062': '1' },
  c: [
    { rec: 'SG25', f: {}, c: [{ rec: 'LIN', f: { '1082': '1' } }] },
    { rec: 'UNS', f: { '0081': 'S' } },
  ],
};
const OUTPUT = { header: { orderNumber: 'PO-1001' } };
const WARNINGS = [
  {
    code: 'USAGE_REQUIRED_NOT_SET',
    severity: 'WARNING',
    message: 'The output field is marked usage: required, and the mapping never sets it',
    path: 'header/currency',
    fieldAddr: 'currency',
  },
  {
    code: 'USAGE_NOT_USED_READ',
    severity: 'WARNING',
    message: 'The input field is marked not-used, and the mapping reads it',
    path: 'SG2/NAD[3035=SU]/C082.1131',
    fieldAddr: 'C082.1131',
  },
];
const result = (id: string, name: string, over: Record<string, unknown>) => ({
  testCase: { id, name },
  passed: false,
  diff: null,
  output: null,
  error: null,
  ...over,
});
const report = (warnings: unknown[]) => ({
  passed: 1,
  failed: 1,
  cases: [
    result('c-pass', 'Two-line order', { passed: true, output: OUTPUT }),
    result('c-fail', 'Unit codes', { diff: '@@ lines/line[1]/unit @@\n-PCE\n+EA', output: OUTPUT }),
  ],
  warnings,
});

type Op = { operationName: string; variables: Record<string, unknown> };
let calls: Op[] = [];
let requests: { method: string; url: string }[] = [];
let reports: unknown[] = [];
let filesFail = false;
let downloadFails = false;

beforeEach(() => {
  calls = [];
  requests = [];
  reports = [report(WARNINGS), report([])];
  push.mockReset();
  filesFail = false;
  downloadFails = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== '/api/graphql') {
        requests.push({ method: init?.method ?? 'GET', url });
        if (downloadFails && (init?.method ?? 'GET') === 'GET') {
          return new Response('gone', { status: 500 });
        }
        return new Response(init?.method === 'PUT' ? null : "UNH+1+ORDERS:D:96A:UN'", {
          status: 200,
        });
      }
      const body = JSON.parse(String(init?.body)) as Op;
      calls.push(body);
      if (filesFail && body.operationName === 'MappingTestFiles') {
        return new Response(
          JSON.stringify({ data: null, errors: [{ message: 'presigning is unavailable' }] }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      const data = ((): unknown => {
        switch (body.operationName) {
          case 'MappingStudio':
            return { mapping };
          case 'MappingGrammars':
            return { from: [overlayGrammar], to: [jsonOrderGrammar] };
          case 'ReferenceCodeLists':
            return { codeLists: [] };
          case 'MappingTestFiles':
            return {
              mapping: {
                id: MAPPING_ID,
                testCases: mapping.testCases.map((c) => ({
                  id: c.id,
                  inputDownloadUrl: INPUT_URL,
                  expectedDownloadUrl: EXPECTED_URL,
                })),
              },
            };
          case 'CreateSampleUpload':
          case 'CreateConfigUpload': {
            const purpose = String(body.variables.purpose ?? 'SAMPLE');
            return {
              createUpload: {
                uploadKey: `t/acme/uploads/${purpose.toLowerCase()}/1`,
                url: `https://upload.invalid/${purpose}`,
                headers: {},
              },
            };
          }
          case 'ParseSample':
            return { parseSample: { ok: true, documents: 1, tree: INPUT_TREE, issues: [] } };
          case 'TestMapping':
            return { testMapping: reports.shift() ?? report([]) };
          case 'UpsertMappingTestCase':
            return {
              upsertMappingTestCase: {
                testCase: {
                  id: 'c-new',
                  name: body.variables.input && (body.variables.input as { name: string }).name,
                  ctxFixture: (body.variables.input as { ctxFixture: unknown }).ctxFixture,
                },
                errors: [],
              },
            };
          case 'SaveMappingDraft':
            return {
              saveMappingDraft: {
                mapping: { id: 'm-new', draft: mapping.draft, versions: [mapping.draft] },
                errors: [],
              },
            };
          case 'MappingList':
            return { mappings: [] };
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

async function renderStudio(role: Role = 'DEVELOPER', link: StudioLink = {}) {
  render(
    <TenantProviders tenant="acme" role={role}>
      <MappingStudio id={MAPPING_ID} link={link} />
    </TenantProviders>,
  );
  await screen.findByRole('heading', { level: 1, name: mapping.name });
}

const opNames = () => calls.map((c) => c.operationName);
const editor = () => screen.getByRole('textbox', { name: /Mapping GLOBEX-ORDER-JSON/ });
const treeNode = (region: string, label: string) =>
  within(screen.getByRole('region', { name: region })).getByRole('button', {
    name: new RegExp(`^${label.replace(/[[\]]/g, '\\$&')}\\b`),
  });

describe('WP-528 input and output trees (AC6, AC1)', () => {
  it('REQ-API-005 selecting a case parses its input through inputDownloadUrl and parseSample', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Two-line order (not run)' }));
    await screen.findByRole('region', { name: 'Input tree' });
    expect(requests).toEqual([
      { method: 'GET', url: INPUT_URL },
      { method: 'PUT', url: 'https://upload.invalid/SAMPLE' },
    ]);
    expect(calls.find((c) => c.operationName === 'ParseSample')?.variables).toEqual({
      grammarId: OVERLAY_ID,
      uploadKey: 't/acme/uploads/sample/1',
    });
    expect(treeNode('Input tree', 'LIN').textContent).toContain('Line item');
  });

  it('REQ-GRM-017 hovering an input tree node shows partner notes with their layer', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Two-line order (not run)' }));
    await screen.findByRole('region', { name: 'Input tree' });
    await user.hover(treeNode('Input tree', 'UNS'));
    const hint = screen.getAllByTestId('tree-hint')[0] as HTMLElement;
    expect(hint.textContent).toContain('Notes (Overlay ORDERS_GLOBEX v2): Globex always sends S.');
    await user.hover(treeNode('Input tree', 'LIN'));
    expect(hint.textContent).toContain('SG25/LIN Line item');
    expect(hint.textContent).toContain('Usage: required');
    expect(hint.textContent).toContain('To identify a line item and configuration.');
    expect(hint.textContent).toContain("Example: LIN+1++4000862141404:EN'");
  });

  it('REQ-WEB-007 tree hints follow keyboard focus', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Two-line order (not run)' }));
    await screen.findByRole('region', { name: 'Input tree' });
    fireEvent.focus(treeNode('Input tree', 'UNS'));
    expect(screen.getAllByTestId('tree-hint')[0]?.textContent).toContain('Globex always sends S.');
  });

  it('REQ-SCR-011 the output pane shows the output tree, and a failing case switches to its diff', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Run tests' }));
    await user.click(await screen.findByRole('button', { name: 'Two-line order (passed)' }));
    const number = await waitFor(() => treeNode('Produced output', 'orderNumber'));
    expect(number.textContent).toContain('Order number');
    expect(number.textContent).toContain('PO-1001');
    expect(screen.getByRole('link', { name: 'Open the expected file' }).getAttribute('href')).toBe(
      EXPECTED_URL,
    );
    await user.click(screen.getByRole('button', { name: 'Unit codes (failed)' }));
    expect(
      screen.getByRole('region', { name: 'Structural diff against the expected output' })
        .textContent,
    ).toContain('+EA');
    await user.click(screen.getByRole('button', { name: 'Output' }));
    expect(treeNode('Produced output', 'header')).toBeTruthy();
  });
});

describe('WP-528 case files (AC6, review of #130)', () => {
  it('REQ-API-005 a developer requests the audited download URLs only after selecting a case', async () => {
    const user = userEvent.setup();
    await renderStudio('DEVELOPER');
    expect(opNames()).not.toContain('MappingTestFiles');
    await user.click(screen.getByRole('button', { name: 'Run tests' }));
    await screen.findByRole('button', { name: 'Two-line order (passed)' });
    expect(opNames()).not.toContain('MappingTestFiles');
    await user.click(screen.getByRole('button', { name: 'Two-line order (passed)' }));
    await waitFor(() => expect(opNames()).toContain('MappingTestFiles'));
    expect(opNames().filter((n) => n === 'MappingTestFiles')).toHaveLength(1);
  });

  it('REQ-API-005 a failed MappingTestFiles shows an error in the input pane and for the expected file, and can be retried', async () => {
    filesFail = true;
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Run tests' }));
    await user.click(await screen.findByRole('button', { name: 'Two-line order (passed)' }));
    const problem = await screen.findByTestId('case-files-problem');
    expect(problem.textContent).toBe(
      "The case's files could not be loaded: presigning is unavailable",
    );
    expect(screen.getByTestId('expected-file-problem').textContent).toContain(
      "The case's files could not be loaded",
    );
    expect(screen.queryByRole('link', { name: 'Open the expected file' })).toBeNull();
    expect(requests).toEqual([]);
    filesFail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('region', { name: 'Input tree' });
    expect(screen.queryByTestId('case-files-problem')).toBeNull();
    expect(screen.getByRole('link', { name: 'Open the expected file' })).toBeTruthy();
  });

  it('REQ-API-005 after a failed download the same case can be retried', async () => {
    downloadFails = true;
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Two-line order (not run)' }));
    expect(
      await screen.findByText(
        'The input could not be parsed: the input file could not be downloaded (HTTP 500)',
      ),
    ).toBeTruthy();
    downloadFails = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('region', { name: 'Input tree' });
    expect(requests.filter((r) => r.method === 'GET')).toHaveLength(2);
  });
});

describe('WP-528 history (AC2)', () => {
  it('REQ-SCR-010 history lists every version with status, notes, author and time', async () => {
    await renderStudio();
    const table = screen.getByRole('table', { name: 'Mapping versions' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^v2draftDana Developer/),
      expect.stringMatching(/^v1publishedFirst releaseDana Developer/),
    ]);
    expect(rows[1]?.querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-12-01T10:00:00.000Z',
    );
  });

  it('REQ-SCR-010 a diff between a version and the draft renders side by side', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Diff version 1 with the draft' }));
    const diff = screen.getByRole('region', { name: 'Diff between version 1 and the draft' });
    expect(diff.querySelector('del')?.textContent).toContain("'1229'");
    expect(diff.querySelector('ins')?.textContent).toContain("'1082'");
  });

  it("REQ-WEB-007 SC 2.5.3 the Diff and Open buttons' names contain their visible text", async () => {
    const user = userEvent.setup();
    await renderStudio();
    const diff = screen.getByRole('button', { name: 'Diff version 1 with the draft' });
    const open = screen.getByRole('button', { name: 'Open version 1' });
    for (const control of [diff, open]) {
      const name = control.getAttribute('aria-label') ?? '';
      expect(nameContainsText(name, control.textContent ?? ''), name).toBe(true);
    }
    await user.click(diff);
    expect(diff.getAttribute('aria-pressed')).toBe('true');
  });

  it('REQ-SCR-010 a published version opens read-only', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Open version 1' }));
    expect(editor().hasAttribute('readonly')).toBe(true);
    expect(editor().getAttribute('aria-label')).toContain('version 1 (read-only)');
    expect((editor() as HTMLTextAreaElement).value).toBe(PUBLISHED_SOURCE);
    expect(screen.getByText('Viewing version 1 (published), read-only.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back to the draft' }));
    expect(screen.getByRole('button', { name: 'Save draft' }).hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Back to the draft' }));
    expect(editor().hasAttribute('readonly')).toBe(false);
    expect((editor() as HTMLTextAreaElement).value).toBe(SECTION_10_MAPPING);
  });
});

describe('WP-528 test cases (AC3)', () => {
  it('REQ-API-005 adding a case uploads both files and upserts their keys and the fixture', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Add test case' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add test case' });
    await user.type(within(dialog).getByLabelText('Name'), 'Three lines');
    await user.upload(within(dialog).getByLabelText('Input file'), new File(['UNA'], 'in.edi'));
    await user.upload(
      within(dialog).getByLabelText('Expected output file'),
      new File(['{}'], 'out.json'),
    );
    const fixture = within(dialog).getByLabelText('Context fixture (JSON)');
    await user.clear(fixture);
    fireEvent.change(fixture, { target: { value: '{"partners": {"from": "GLOBEX"}}' } });
    await user.click(within(dialog).getByRole('button', { name: 'Save test case' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests).toEqual([
      { method: 'PUT', url: 'https://upload.invalid/MAPPING_TEST_INPUT' },
      { method: 'PUT', url: 'https://upload.invalid/MAPPING_TEST_EXPECTED' },
    ]);
    expect(calls.find((c) => c.operationName === 'UpsertMappingTestCase')?.variables).toEqual({
      input: {
        mappingId: MAPPING_ID,
        name: 'Three lines',
        ctxFixture: { partners: { from: 'GLOBEX' } },
        inputUploadKey: 't/acme/uploads/mapping_test_input/1',
        expectedUploadKey: 't/acme/uploads/mapping_test_expected/1',
      },
    });
    expect(screen.getByRole('button', { name: 'Three lines (not run)' })).toBeTruthy();
  });

  it('REQ-API-005 invalid fixture JSON is refused before anything is sent', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Edit Unit codes' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit test case Unit codes' });
    await user.upload(within(dialog).getByLabelText('Input file'), new File(['UNA'], 'in.edi'));
    fireEvent.change(within(dialog).getByLabelText('Context fixture (JSON)'), {
      target: { value: '{"partner": ' },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Save test case' }));
    expect(within(dialog).getByTestId('test-case-problem').textContent).toMatch(
      /^The context fixture is not valid JSON/,
    );
    expect(requests).toEqual([]);
    expect(opNames()).not.toContain('CreateConfigUpload');
    expect(opNames()).not.toContain('UpsertMappingTestCase');
  });
});

describe('WP-528 usage warnings (AC4)', () => {
  it('REQ-SCR-011 both warnings appear with their paths and disappear when the next report has none', async () => {
    const user = userEvent.setup();
    await renderStudio();
    expect(screen.queryByTestId('usage-warnings')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Run tests' }));
    const warnings = await screen.findByTestId('usage-warnings');
    expect(warnings.textContent).toContain('header/currency');
    expect(warnings.textContent).toContain('USAGE_REQUIRED_NOT_SET');
    expect(warnings.textContent).toContain('SG2/NAD[3035=SU]/C082.1131');
    expect(warnings.textContent).toContain('USAGE_NOT_USED_READ');
    // Warnings never change the counts (REQ-SCR-011).
    expect(screen.getByText('1 passed, 1 failed')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Run tests' }));
    await waitFor(() => expect(screen.queryByTestId('usage-warnings')).toBeNull());
  });
});

describe('WP-528 links (AC5)', () => {
  it('CR-020 ?line=12 puts the cursor on line 12 of the draft', async () => {
    await renderStudio('DEVELOPER', { line: 12 });
    expect(editor().getAttribute('data-goto')).toBe('12');
    expect(editor().hasAttribute('readonly')).toBe(false);
  });

  it('CR-020 ?version=1&line=5 opens the published version read-only at line 5', async () => {
    await renderStudio('DEVELOPER', { version: 1, line: 5 });
    expect((editor() as HTMLTextAreaElement).value).toBe(PUBLISHED_SOURCE);
    expect(editor().hasAttribute('readonly')).toBe(true);
    expect(editor().getAttribute('data-goto')).toBe('5');
  });

  it('CR-020 an unknown version falls back to the draft with a notice', async () => {
    await renderStudio('DEVELOPER', { version: 9 });
    expect(screen.getByTestId('version-notice').textContent).toContain(
      'Version 9 does not exist; showing the draft.',
    );
    expect((editor() as HTMLTextAreaElement).value).toBe(SECTION_10_MAPPING);
    expect(editor().hasAttribute('readonly')).toBe(false);
  });
});

describe('WP-528 new mapping (AC7)', () => {
  it('REQ-GRM-018 New mapping saves a draft from the skeleton for the chosen types and opens it', async () => {
    const user = userEvent.setup();
    render(
      <TenantProviders tenant="acme" role={developer}>
        <NewMapping />
      </TenantProviders>,
    );
    await user.click(screen.getByRole('button', { name: 'New mapping' }));
    const dialog = await screen.findByRole('dialog', { name: 'New mapping' });
    await user.type(within(dialog).getByLabelText('Code'), 'X12-850-JSON');
    await user.type(within(dialog).getByLabelText('Name'), '850 to JSON');
    await user.selectOptions(within(dialog).getByLabelText('From editype'), 'X12');
    await user.type(within(dialog).getByLabelText('From message type'), '850');
    await user.type(within(dialog).getByLabelText('To message type'), 'acme_order_v1');
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/config/mappings/m-new'));
    const input = calls.find((c) => c.operationName === 'SaveMappingDraft')?.variables.input as {
      source: string;
      mappingId?: string;
    };
    expect(input).toMatchObject({
      code: 'X12-850-JSON',
      name: '850 to JSON',
      fromEditype: 'X12',
      fromMessageType: '850',
      toEditype: 'JSON',
      toMessageType: 'acme_order_v1',
    });
    expect(input.mappingId).toBeUndefined();
    expect(input.source).toContain("from: { editype: 'x12', messageType: '850' }");
    expect(input.source).toContain("to: { editype: 'json', messageType: 'acme_order_v1' }");
  });
});

describe('WP-528 roles (AC8)', () => {
  for (const role of ['OPERATOR', 'VIEWER'] as const) {
    it(`REQ-WEB-004 ${role} sees none of the new edit controls`, async () => {
      const user = userEvent.setup();
      await renderStudio(role);
      for (const name of ['Add test case', 'Edit Unit codes', 'Upload and parse']) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(screen.getByText('Your role cannot parse input files.')).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Two-line order (not run)' }));
      // History stays readable, and opening a version is read-only anyway.
      await user.click(screen.getByRole('button', { name: 'Open version 1' }));
      expect(editor().hasAttribute('readonly')).toBe(true);
      // No audited download URL is asked for without the parse capability.
      expect(opNames()).not.toContain('MappingTestFiles');
    });

    it(`REQ-WEB-004 ${role} sees no New mapping button`, async () => {
      render(
        <TenantProviders tenant="acme" role={role}>
          <MappingList />
        </TenantProviders>,
      );
      await screen.findByRole('heading', { level: 1, name: 'Mappings' });
      expect(screen.queryByRole('button', { name: 'New mapping' })).toBeNull();
    });
  }

  it('REQ-WEB-004 a developer sees New mapping on the list', async () => {
    render(
      <TenantProviders tenant="acme" role={developer}>
        <MappingList />
      </TenantProviders>,
    );
    expect(await screen.findByRole('button', { name: 'New mapping' })).toBeTruthy();
  });
});
