// @vitest-environment happy-dom
// WP-835 the studio's Code and Visual tabs over one draft (REQ-WEB-015): edits flow both ways
// (AC1), a visual save of a WP-207 sample shows no diff to published (AC2), a syntax error keeps
// the Code tab and says why the Visual tab is unavailable (AC3), viewers cannot change anything
// (AC4), the parser worker starts only when the Visual tab opens (AC5), publishing still needs
// every case to pass (AC6), and unsaved changes are guarded (deliverable 2).

import { parseMapping } from '@spur/mapping-graph/parse';
import type { Role } from '@spur/ui';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MappingStudio } from '../src/components/mappings/mapping-studio';
import { TenantProviders } from '../src/components/providers';
import { handleParse } from '../src/lib/mappings/parse-handler';
import { UNSAVED_PROMPT } from '../src/lib/mappings/unsaved';
import { jsonOrderGrammar, packGrammar } from './fixtures/grammars';
import { sampleMapping } from './fixtures/section-10-sample';

// Monaco needs a real browser; a textarea stands in for it (the e2e specs use the real editor).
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

/** The parse worker, run in the test's thread through the same request handler. */
class FakeWorker {
  static made = 0;
  /** How long a parse takes, in milliseconds. */
  static delay = 0;
  /** A delay per source text, for replies that arrive out of order. */
  static delayFor: ((source: string) => number) | null = null;
  /** Every source text sent to a worker. */
  static sent: string[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  constructor() {
    FakeWorker.made += 1;
  }
  postMessage(data: unknown) {
    const source = (data as { source: string }).source;
    FakeWorker.sent.push(source);
    const delay = FakeWorker.delayFor?.(source) ?? FakeWorker.delay;
    setTimeout(() => this.onmessage?.({ data: handleParse(data, parseMapping) }), delay);
  }
  terminate() {}
}

const SAMPLE = sampleMapping('edifact-orders-to-json');

/**
 * The Visual tab's waits: a parse plus React Flow's first render can take seconds on a loaded CI
 * runner, so they get a generous bound of their own.
 */
const VISUAL = { timeout: 15_000 };
vi.setConfig({ testTimeout: 45_000 });

beforeAll(async () => {
  // The cold import of the lazy Visual pane (React Flow, the canvas) and the parser's first run
  // happen here, untimed, instead of inside the first test's waits.
  await import('../src/components/mappings/mapping-visual');
  handleParse({ id: 0, source: SAMPLE }, parseMapping);
  // React Flow measures with ResizeObserver and DOMMatrixReadOnly, which happy-dom lacks.
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class Matrix {
    m22 = 1;
  }
  vi.stubGlobal('ResizeObserver', Observer);
  vi.stubGlobal('DOMMatrixReadOnly', Matrix);
});

const MAPPING_ID = '018f0000-0000-7000-8000-00000000b835';
const version = (n: number, status: string, source: string) => ({
  id: `v${n}`,
  version: n,
  status,
  source,
  notes: null,
  createdAt: '2026-12-01T10:00:00Z',
  createdBy: null,
});
const mappingWith = (draft: string, published = draft) => ({
  id: MAPPING_ID,
  code: 'ACME-ORDER-JSON',
  name: 'Purchase order to Acme JSON',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS_D96A',
  toEditype: 'JSON',
  toMessageType: 'acme_order_v1',
  currentVersion: version(1, 'PUBLISHED', published),
  draft: version(2, 'DRAFT', draft),
  versions: [],
  testCases: [{ id: 'c-1', name: 'Two-line order' }],
});
const PASSING = { passed: 1, failed: 0, cases: [] };
const FAILING = {
  passed: 0,
  failed: 1,
  cases: [
    {
      testCase: { id: 'c-1', name: 'Two-line order' },
      passed: false,
      diff: '-a\n+b',
      output: {},
      error: null,
    },
  ],
};

type Op = { operationName: string; variables: Record<string, unknown> };
let calls: Op[] = [];
let mapping = mappingWith(SAMPLE);
let report: unknown = PASSING;

beforeEach(() => {
  calls = [];
  mapping = mappingWith(SAMPLE);
  report = PASSING;
  FakeWorker.made = 0;
  FakeWorker.delay = 0;
  FakeWorker.delayFor = null;
  FakeWorker.sent = [];
  vi.stubGlobal('Worker', FakeWorker);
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
          case 'ConfigCodeLists':
            return { codeLists: [] };
          case 'SaveMappingDraft':
            return {
              saveMappingDraft: {
                mapping: { id: MAPPING_ID, draft: mapping.draft, versions: [mapping.draft] },
                errors: [],
              },
            };
          case 'TestMapping':
            return { testMapping: report };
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
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'DOMMatrixReadOnly',
    class {
      m22 = 1;
    },
  );
});

async function renderStudio(role: Role = 'DEVELOPER') {
  render(
    <TenantProviders tenant="acme" role={role}>
      <a href="/t/acme/partners">Partners</a>
      <MappingStudio id={MAPPING_ID} />
    </TenantProviders>,
  );
  await screen.findByRole('heading', { level: 1, name: mapping.name });
}

const editor = () =>
  screen.getByRole('textbox', {
    name: /Mapping ACME-ORDER-JSON source/,
    hidden: true,
  }) as HTMLTextAreaElement;
const tab = (name: 'Code' | 'Visual') => screen.getByRole('tab', { name });
const stepList = () => screen.getByRole('list', { name: 'Step order' });

async function openVisual(user: ReturnType<typeof userEvent.setup>) {
  await user.click(tab('Visual'));
  await screen.findByTestId('mapping-canvas', {}, VISUAL);
}

/** Adds `lineNumber: sg.one('LIN')?.get('1082')` in the loop with the canvas's keyboard form. */
async function addLineNumber(user: ReturnType<typeof userEvent.setup>) {
  const form = await screen.findByRole('form', { name: 'Add a mapping line' }, VISUAL);
  await user.selectOptions(within(form).getByLabelText('Input field'), 'SG25/LIN · 1082');
  await user.selectOptions(within(form).getByLabelText('Output field'), 'lines/line · lineNumber');
  await user.selectOptions(within(form).getByLabelText('Where'), 'Step 5: for each SG25');
  await user.click(within(form).getByRole('button', { name: 'Add mapping line' }));
  // WP-922: the loop's write already sets lineNumber, so the form asks first; Replace it.
  const ask = await screen.findByRole('dialog', {
    name: 'lines/line · lineNumber is already mapped',
  });
  await user.click(within(ask).getByRole('button', { name: 'Replace' }));
}
const ADDED = "lineNumber: sg.one('LIN')?.get('1082'),";

const savedSource = () =>
  (
    calls.findLast((c) => c.operationName === 'SaveMappingDraft')?.variables.input as {
      source: string;
    }
  )?.source;

describe('WP-835 AC1 one draft in two tabs', () => {
  it('WP-835 AC1 REQ-WEB-015 a canvas edit appears in the Code tab and marks the draft unsaved', async () => {
    const user = userEvent.setup();
    await renderStudio();
    expect(tab('Code').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    await openVisual(user);
    await addLineNumber(user);
    expect(editor().value).toContain(ADDED);
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Publish' })).toHaveProperty('disabled', true);
    await user.click(tab('Code'));
    expect(tab('Code').getAttribute('aria-selected')).toBe('true');
    expect(editor().value).toContain(ADDED);
  });

  it('WP-835 AC1 REQ-WEB-015 a code edit appears on the canvas after the debounce, with no lost keystrokes', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    await user.click(tab('Code'));
    const at = SAMPLE.indexOf('return out;');
    await user.type(editor(), 'const extra = po;\n    ', {
      initialSelectionStart: at,
      initialSelectionEnd: at,
    });
    expect(editor().value).toBe(`${SAMPLE.slice(0, at)}const extra = po;\n    ${SAMPLE.slice(at)}`);
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    await user.click(tab('Visual'));
    await waitFor(
      () => expect(within(stepList()).getByText(/const extra = po;/)).toBeTruthy(),
      VISUAL,
    );
    // A canvas edit after the code edit keeps every keystroke of both.
    await addLineNumber(user);
    expect(editor().value).toContain('const extra = po;');
    expect(editor().value).toContain(ADDED);
  });

  it('WP-835 AC1 the canvas offers no edit while it is behind the code', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    await user.click(tab('Code'));
    fireEvent.change(editor(), {
      target: { value: SAMPLE.replace('return out;', 'const later = po;\n    return out;') },
    });
    FakeWorker.delay = 100;
    await user.click(tab('Visual'));
    expect(screen.queryByRole('form', { name: 'Add a mapping line' })).toBeNull();
    expect(screen.getByText('Updating the canvas from the code…')).toBeTruthy();
    await screen.findByRole('form', { name: 'Add a mapping line' }, VISUAL);
    expect(within(stepList()).getByText(/const later = po;/)).toBeTruthy();
  });

  it('WP-835 AC1 a late reply for an older text never replaces the graph of a newer one', async () => {
    const OLD = SAMPLE.replace('return out;', 'const older = po;\n    return out;');
    const NEW = SAMPLE.replace('return out;', 'const newer = po;\n    return out;');
    // The older text's parse is slow and the newer one's fast, so their replies cross.
    FakeWorker.delayFor = (source) => (source === OLD ? 1_500 : 0);
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    await user.click(tab('Code'));
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    fireEvent.change(editor(), { target: { value: OLD } });
    // The older text's debounced parse goes out; the newer text follows before its reply.
    await waitFor(() => expect(FakeWorker.sent).toContain(OLD), VISUAL);
    fireEvent.change(editor(), { target: { value: NEW } });
    await waitFor(() => expect(FakeWorker.sent).toContain(NEW), VISUAL);
    // Past the older reply: had it replaced the graph, the canvas would be behind and parse again.
    await sleep(1_800);
    await user.click(tab('Visual'));
    expect(screen.queryByText('Updating the canvas from the code…')).toBeNull();
    expect(within(stepList()).getByText(/const newer = po;/)).toBeTruthy();
    expect(within(stepList()).queryByText(/const older = po;/)).toBeNull();
    expect(FakeWorker.sent.filter((s) => s === NEW)).toHaveLength(1);
    expect(editor().value).toBe(NEW);
  });

  it('WP-835 deliverable 1 "Edit in code" on a code node opens the Code tab at its line', async () => {
    mapping = mappingWith(sampleMapping('x12-demo-to-xml'));
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    const [edit] = screen.getAllByRole('button', { name: /^Edit in code: step/ });
    await user.click(edit as HTMLElement);
    expect(tab('Code').getAttribute('aria-selected')).toBe('true');
    expect(Number(editor().dataset.goto)).toBeGreaterThan(1);
  });
});

describe('WP-835 AC2 a visual save shows only real changes', () => {
  for (const name of [
    'edifact-orders-to-json',
    'csv-orders-to-edifact',
    'orders-skip-and-fail',
    'x12-demo-to-xml',
  ]) {
    it(`WP-835 AC2 REQ-WEB-015 saving ${name} from the Visual tab gives no diff to published`, async () => {
      const source = sampleMapping(name);
      mapping = mappingWith(source);
      const user = userEvent.setup();
      await renderStudio();
      await openVisual(user);
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      await screen.findByText(/Tests ran/);
      expect(savedSource()).toBe(source);
      await user.click(screen.getByRole('button', { name: 'Publish' }));
      const dialog = await screen.findByRole('dialog');
      const diff = within(dialog).getByRole('region', { name: 'Diff from the published version' });
      expect(diff.querySelectorAll('ins, del')).toHaveLength(0);
    });
  }

  it('WP-835 AC2 REQ-WEB-015 a canvas edit changes only the edited step in the diff to published', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    const form = await screen.findByRole('form', { name: 'Add a mapping line' }, VISUAL);
    await user.selectOptions(within(form).getByLabelText('Input field'), 'BGM · 1004');
    await user.selectOptions(within(form).getByLabelText('Output field'), 'header · fax');
    await user.click(within(form).getByRole('button', { name: 'Add mapping line' }));
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Tests ran/);
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    const diff = within(dialog).getByRole('region', { name: 'Diff from the published version' });
    const text = (sel: string) =>
      [...diff.querySelectorAll(sel)].map((n) => (n.textContent ?? '').slice(2));
    // The edited step is the header object: it is reprinted in the printer's style (WP-831);
    // no other line of the script changes.
    const header = /^ {4}out\.set\('header', \{\n[\s\S]*?^ {4}\}\);$/m.exec(SAMPLE)?.[0] ?? '';
    expect(header).not.toBe('');
    for (const removed of text('del')) expect(header.split('\n')).toContain(removed);
    expect(text('ins')).toContain("      fax: inn.value('BGM', '1004'),");
  });
});

describe('WP-835 AC3 a script the parser cannot read', () => {
  const BROKEN = SAMPLE.replace('return out;', 'return out +;');

  it('WP-835 AC3 REQ-WEB-015 the Visual tab says why it is unavailable and the Code tab keeps the text', async () => {
    mapping = mappingWith(BROKEN, SAMPLE);
    const user = userEvent.setup();
    await renderStudio();
    await user.click(tab('Visual'));
    const why = await screen.findByText(
      /^The Visual tab is unavailable: syntax error: /,
      {},
      VISUAL,
    );
    expect(why.textContent).toMatch(/\(line \d+, column \d+\)/);
    expect(screen.queryByTestId('mapping-canvas')).toBeNull();
    const line = BROKEN.split('\n').findIndex((l) => l.includes('return out +;')) + 1;
    await user.click(screen.getByRole('button', { name: `Go to line ${line} in the Code tab` }));
    expect(tab('Code').getAttribute('aria-selected')).toBe('true');
    expect(editor().dataset.goto).toBe(String(line));
    expect(editor().value).toBe(BROKEN);
    // The Code tab still edits; fixing the script brings the canvas back.
    fireEvent.change(editor(), { target: { value: SAMPLE } });
    await user.click(tab('Visual'));
    await screen.findByTestId('mapping-canvas', {}, VISUAL);
  });
});

describe('WP-835 AC4 viewers (REQ-WEB-004)', () => {
  it('WP-835 AC4 REQ-WEB-004 a viewer opens the Visual tab and is offered no edit', async () => {
    const user = userEvent.setup();
    await renderStudio('VIEWER');
    await openVisual(user);
    expect(screen.getAllByTestId('canvas-node').length).toBeGreaterThan(0);
    expect(screen.queryByRole('form', { name: 'Add a mapping line' })).toBeNull();
    expect(screen.queryByRole('form', { name: /Add a step/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Move|Remove) step/ })).toBeNull();
    expect(document.querySelectorAll('.react-flow__handle.connectable')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
    expect(editor().value).toBe(SAMPLE);
  });
});

describe('WP-835 AC5 the parser loads with the Visual tab (Q-970)', () => {
  it('WP-835 AC5 Q-970 the parser worker starts only when the Visual tab first opens', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Tests ran/);
    expect(FakeWorker.made).toBe(0);
    await openVisual(user);
    expect(FakeWorker.made).toBe(1);
    await user.click(tab('Code'));
    await openVisual(user);
    expect(FakeWorker.made).toBe(1);
  });
});

describe('WP-835 AC6 publishing still needs every case to pass (REQ-SCR-011)', () => {
  it('WP-835 AC6 REQ-SCR-011 a visual edit with a failing case cannot be published by a developer', async () => {
    report = FAILING;
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    await addLineNumber(user);
    expect(screen.getByText('Save the draft before publishing.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('Tests ran: 0 passed, 1 failed.');
    expect(savedSource()).toContain(ADDED);
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/Publishing is blocked while any test case fails/);
    expect(within(dialog).getByRole('button', { name: 'Publish version 2' })).toHaveProperty(
      'disabled',
      true,
    );
  });
});

describe('WP-835 deliverable 2 unsaved changes', () => {
  it('WP-835 deliverable 2 leaving with unsaved changes asks first; saved changes leave freely', async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const user = userEvent.setup();
    await renderStudio();
    const link = screen.getByRole('link', { name: 'Partners' });
    // A listener after the guard: it sees the clicks the guard lets through, and stops the
    // navigation happy-dom would otherwise start.
    let through = false;
    const after = (e: Event) => {
      if (e.target !== link) return;
      through = !e.defaultPrevented;
      e.preventDefault();
    };
    window.addEventListener('click', after);
    const click = () => {
      through = false;
      fireEvent.click(link);
      return through ? 'through' : 'stopped';
    };
    const unload = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    // Nothing changed: no question, and the click goes through.
    expect(click()).toBe('through');
    expect(confirm).not.toHaveBeenCalled();
    expect(unload()).toBe(false);

    await openVisual(user);
    await addLineNumber(user);
    expect(click()).toBe('stopped');
    expect(confirm).toHaveBeenCalledWith(UNSAVED_PROMPT);
    expect(unload()).toBe(true);
    confirm.mockReturnValueOnce(true);
    expect(click()).toBe('through');

    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Tests ran/);
    confirm.mockClear();
    expect(click()).toBe('through');
    expect(confirm).not.toHaveBeenCalled();
    expect(unload()).toBe(false);
    window.removeEventListener('click', after);
  });
});

// WP-924b movable nodes (REQ-WEB-025): a node move is a draft change like any other.
describe('WP-924b movable nodes in the studio', () => {
  const DATE_NAME = 'Step 4, output field: header · orderDate';
  const dateNode = () =>
    document.querySelector<HTMLElement>(
      `.react-flow__node[aria-label="${DATE_NAME}"]`,
    ) as HTMLElement;
  const drawnAt = () => {
    const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(dateNode().style.transform);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  };
  const nudge = (key = 'ArrowRight') => {
    dateNode().focus();
    fireEvent.keyDown(dateNode(), { key, shiftKey: true });
  };
  /** The sample with the order date moved one grid step right, as the canvas writes it. */
  async function movedSample(): Promise<string> {
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    nudge();
    const text = editor().value;
    cleanup();
    return text;
  }
  const diffOf = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    const diff = within(dialog).getByRole('region', { name: 'Diff from the published version' });
    const text = (sel: string) =>
      [...diff.querySelectorAll(sel)].map((n) => (n.textContent ?? '').slice(2));
    return { dialog, ins: text('ins'), del: text('del') };
  };

  it('WP-924b AC1 REQ-WEB-025 REQ-SCR-011 a nudge changes only the block, marks the draft unsaved, shows in the diff and saving runs the tests', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    nudge();
    const text = editor().value;
    expect(text.startsWith(SAMPLE)).toBe(true);
    expect(text.slice(SAMPLE.length)).toMatch(
      /^\/\* spur-layout v1 \{"nodes":\{"[0-9a-f]{16}":\[\d+,\d+\]\},"sum":"[0-9a-f]{8}"\} \*\/\n?$/,
    );
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect(
      within(screen.getByRole('region', { name: 'Mapping canvas' })).getByRole('status')
        .textContent,
    ).toBe(`Moved node ${DATE_NAME}`);
    await user.click(tab('Code'));
    expect(editor().value).toBe(text);
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Tests ran/);
    expect(calls.some((c) => c.operationName === 'TestMapping')).toBe(true);
    expect(savedSource()).toBe(text);
    const { ins, del } = await diffOf(user);
    expect(del).toEqual([]);
    expect(ins).toHaveLength(1);
    expect(ins[0]).toMatch(/^\/\* spur-layout v1 /);
  });

  it('WP-924b AC1 REQ-SCR-011 a layout change with a failing case cannot be published', async () => {
    report = FAILING;
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    nudge();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('Tests ran: 0 passed, 1 failed.');
    const { dialog } = await diffOf(user);
    expect(within(dialog).getByRole('button', { name: 'Publish version 2' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('WP-924b AC1 Reset layout removes only the block lines', async () => {
    const moved = await movedSample();
    mapping = mappingWith(moved, moved);
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    await user.click(screen.getByRole('button', { name: 'Reset layout' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Reset the layout?' })).getByRole('button', {
        name: 'Reset',
      }),
    );
    expect(editor().value).toBe(SAMPLE);
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Tests ran/);
    const { ins, del } = await diffOf(user);
    expect(ins).toEqual([]);
    expect(del).toHaveLength(1);
    expect(del[0]).toMatch(/^\/\* spur-layout v1 /);
  });

  it('WP-924b AC2 with a block, saving from the Visual tab without a move gives no diff', async () => {
    const moved = await movedSample();
    mapping = mappingWith(moved, moved);
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Tests ran/);
    expect(savedSource()).toBe(moved);
    const { ins, del } = await diffOf(user);
    expect([...ins, ...del]).toEqual([]);
  });

  it('WP-924b AC3 stored positions survive a reload and tab switches', async () => {
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    const before = drawnAt();
    nudge();
    const after = drawnAt();
    expect(after).not.toEqual(before);
    await user.click(tab('Code'));
    await openVisual(user);
    expect(drawnAt()).toEqual(after);
    // A reload: the studio opens the saved text again.
    const moved = editor().value;
    cleanup();
    mapping = mappingWith(moved, moved);
    await renderStudio();
    await openVisual(userEvent.setup());
    await waitFor(() => expect(drawnAt()).toEqual(after), VISUAL);
  });

  it('WP-924b AC4 a hand-edited block shows the warning and the computed layout; tests and publishing still work', async () => {
    const moved = await movedSample();
    const broken = moved.replace(/"sum":"[0-9a-f]{8}"/, '"sum":"00000000"');
    mapping = mappingWith(broken, SAMPLE);
    const user = userEvent.setup();
    await renderStudio();
    await openVisual(user);
    const note = await screen.findByRole('note', { name: 'Saved layout ignored' });
    expect(note.textContent).toContain('changed by hand');
    const computed = drawnAt();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Tests ran/);
    expect(savedSource()).toBe(broken);
    const { dialog } = await diffOf(user);
    expect(within(dialog).getByRole('button', { name: 'Publish version 2' })).toHaveProperty(
      'disabled',
      false,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    // Fixing the block in the Code tab brings the stored layout back after the debounce.
    await user.click(tab('Code'));
    fireEvent.change(editor(), { target: { value: moved } });
    await user.click(tab('Visual'));
    await waitFor(
      () => expect(screen.queryByRole('note', { name: 'Saved layout ignored' })).toBeNull(),
      VISUAL,
    );
    expect(drawnAt()).not.toEqual(computed);
  });
});

describe('WP-854 room for the grammar panes', () => {
  /** The studio's three columns in DOM order, which is also the order they are shown in. */
  const columns = () =>
    ['Test cases', 'Mapping', 'Output']
      .map((name) => screen.getByRole('region', { name }))
      .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      .map((el) => el.getAttribute('aria-labelledby'));
  const CODE_ORDER = ['mapping-cases-h', 'mapping-code-h', 'mapping-output-h'];
  const ROOMY_ORDER = ['mapping-code-h', 'mapping-cases-h', 'mapping-output-h'];
  const noCssOrder = () => {
    for (const name of ['Test cases', 'Mapping', 'Output']) {
      expect(screen.getByRole('region', { name }).className).not.toMatch(/(^|\s|:)order-/);
    }
  };

  it('WP-854 REQ-WEB-007 WCAG 2.4.3 the DOM order of the columns is the order shown, in both toggle states', async () => {
    const user = userEvent.setup();
    await renderStudio();
    expect(columns()).toEqual(CODE_ORDER);
    await openVisual(user);
    // The mapping is shown first, above the test cases and output, at every width: no CSS order.
    expect(columns()).toEqual(ROOMY_ORDER);
    noCssOrder();
    await user.click(
      screen.getByRole('button', { name: 'Test cases and output beside the canvas' }),
    );
    expect(columns()).toEqual(CODE_ORDER);
    noCssOrder();
    await user.click(
      screen.getByRole('button', { name: 'Test cases and output beside the canvas' }),
    );
    expect(columns()).toEqual(ROOMY_ORDER);
    await user.click(tab('Code'));
    expect(columns()).toEqual(CODE_ORDER);
  });

  it('WP-854 toggling the columns keeps the editors mounted with their state', async () => {
    const user = userEvent.setup();
    await renderStudio();
    const code = editor();
    fireEvent.change(code, { target: { value: `${code.value}\n// kept` } });
    await openVisual(user);
    const canvas = screen.getByTestId('mapping-canvas');
    const form = await screen.findByRole('form', { name: 'Add a mapping line' }, VISUAL);
    const input = within(form).getByLabelText('Input field') as HTMLSelectElement;
    await user.selectOptions(input, 'BGM · 1004');
    const toggle = screen.getByRole('button', { name: 'Test cases and output beside the canvas' });
    await user.click(toggle);
    await user.click(toggle);
    // The same elements, not new ones: nothing remounted, so editor text and undo, the canvas and
    // its choices are as they were.
    expect(screen.getByTestId('mapping-canvas')).toBe(canvas);
    expect(within(form).getByLabelText('Input field')).toBe(input);
    expect(input.value).toBe('BGM · 1004');
    expect(editor()).toBe(code);
    expect(code.value).toContain('// kept');
  });

  it('WP-854 AC1 REQ-WEB-015 the Visual tab gives the mapping the full width, test cases and output below; a toggle puts them back', async () => {
    const user = userEvent.setup();
    await renderStudio();
    const section = screen.getByRole('region', { name: 'Mapping' });
    const name = 'Test cases and output beside the canvas';
    expect(section.className).not.toContain('xl:col-span-2');
    expect(screen.queryByRole('button', { name })).toBeNull();
    await openVisual(user);
    expect(section.className).toContain('xl:col-span-2');
    const toggle = screen.getByRole('button', { name });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await user.click(toggle);
    expect(section.className).not.toContain('xl:col-span-2');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    await user.click(toggle);
    expect(section.className).toContain('xl:col-span-2');
    await user.click(tab('Code'));
    expect(section.className).not.toContain('xl:col-span-2');
    expect(screen.queryByRole('button', { name })).toBeNull();
  });
});
