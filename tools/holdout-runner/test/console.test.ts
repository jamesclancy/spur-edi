import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { seededUser } from '../src/console/browser.ts';
import {
  artifactIdOf,
  type ConsoleRunner,
  consoleRunner,
  itemIdOf,
  type PageOpener,
} from '../src/console/index.ts';
import {
  type AuditViolation,
  type ConsolePage,
  type JourneyEnv,
  type JourneyItem,
  pathOf,
  type Query,
  reachByKeyboard,
  runJourney,
} from '../src/console/journey.ts';
import { consoleEnv, startConsoleServer, webManifest } from '../src/console/server.ts';
import { FEATURES, unsupported } from '../src/features.ts';
import { scenarioStackEnv } from '../src/local/env.ts';
import { loadScenarios } from '../src/manifest.ts';
import { runScenario } from '../src/runner.ts';
import type { GraphqlAnswer, Role, Session } from '../src/target.ts';
import { fakeTarget, tempRoot, v2, writeScenario } from './helpers.ts';

// WP-314m: console journeys (CR-037 section 10) on a fake page: the journey logic, keyboard
// reachability, audits, path resolution and the report rules, without a browser.

/** An element of the fake page, as assistive technology sees it. */
interface El {
  role: string;
  name: string;
  label?: string;
  /** In the Tab order. */
  tabbable?: boolean;
  /** Text on the page beside it; never in a symptom. */
  text?: string;
  /** Shows from this time (fake ms) on, and is gone from `until`. */
  from?: number;
  until?: number;
  checked?: boolean;
  value?: string;
}

const PAGE_TEXT = 'PAGE-TEXT-ORDER-4711';
const FIELD_VALUE = 'FIELD-VALUE-SECRET';
const IDS = {
  mapping: '01940000-0000-7000-8000-00000000aaaa',
  artifact: '01940000-0000-7000-8000-00000000bbbb',
};

function fakePage(
  screens: Record<string, El[]>,
  clock: { t: number },
  statuses: Record<string, number> = {},
  empty: Set<string> = new Set(),
  /** Paths where a modal dialog with text is open; it hides the main landmark (WP-541). */
  dialogs: Set<string> = new Set(),
) {
  let path = '';
  let focus = -1;
  const log: string[] = [];
  const live = () =>
    (screens[path] ?? []).filter(
      (e) => (e.from ?? 0) <= clock.t && (e.until === undefined || clock.t < e.until),
    );
  const find = (q: Query) =>
    live().filter((e) =>
      'label' in q
        ? e.label === q.label
        : e.role === q.role &&
          (typeof q.name === 'string' ? e.name === q.name : q.name.test(e.name)),
    );
  const tabbable = () => live().filter((e) => e.tabbable);
  const theOne = (q: Query) => {
    const found = find(q);
    if (found.length !== 1) throw new Error(`strict mode violation: ${PAGE_TEXT}`);
    return found[0] as El;
  };
  let audit: AuditViolation[] = [];
  const page: ConsolePage = {
    async goto(p) {
      path = p;
      focus = -1;
      log.push(`goto ${p}`);
      return statuses[p] ?? 200;
    },
    // A page with content: a main landmark with text, as every console screen has, unless an
    // open modal dialog hides it; or the open dialog's own text.
    content: async () => ({
      main: (screens[path] ?? []).length > 0 && !empty.has(path) && !dialogs.has(path),
      dialog: dialogs.has(path),
    }),
    count: async (q) => find(q).length,
    async click(q) {
      log.push(`click ${theOne(q).name}`);
    },
    async fill(q, text) {
      theOne(q).value = text;
      log.push(`fill ${theOne(q).label}`);
    },
    async select(q, option) {
      theOne(q).value = option;
      log.push(`select ${theOne(q).label} ${option}`);
    },
    async setChecked(q, on) {
      theOne(q).checked = on;
      log.push(`${on ? 'check' : 'uncheck'} ${theOne(q).label}`);
    },
    async press(key) {
      const order = tabbable();
      if (key === 'Tab') focus = focus + 1 >= order.length ? -1 : focus + 1;
      else if (key === 'Shift+Tab') focus = focus <= -1 ? order.length - 1 : focus - 1;
      else log.push(`press ${key}${focus >= 0 ? ` on ${order[focus]?.name}` : ''}`);
    },
    async focused(q) {
      const found = find(q);
      return found.length === 1 && tabbable()[focus] === found[0];
    },
    focusKey: async () => String(focus),
    async settle() {},
    audit: async () => audit,
  };
  return {
    page,
    log,
    setAudit: (v: AuditViolation[]) => {
      audit = v;
    },
  };
}

function journeyEnv(page: ConsolePage, clock: { t: number }, over: Partial<JourneyEnv> = {}) {
  return {
    page,
    tenantSlug: 'holdout-1',
    keyboard: false,
    itemId: async () => IDS.mapping,
    artifactId: async () => IDS.artifact,
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
    },
    ...over,
  } satisfies JourneyEnv;
}

const ERRORS = '/t/holdout-1/errors';
const errorsScreen = (over: Partial<Record<'retry', Partial<El>>> = {}): El[] => [
  { role: 'link', name: 'Dashboard', tabbable: true },
  { role: 'row', name: 'When Error code DUPLICATE_FILE broken.edi', text: PAGE_TEXT },
  { role: 'checkbox', name: 'Select broken.edi', label: 'Select broken.edi', tabbable: true },
  { role: 'button', name: 'Retry selected (1)', tabbable: true, ...over.retry },
  { role: 'link', name: 'Trace', tabbable: true },
];

const retryJourney: JourneyItem[] = [
  { goto: { screen: 'errors' } },
  { see: { role: 'row', name: '*broken.edi*', count: 1 } },
  { check: { label: 'Select broken.edi' } },
  { click: { role: 'button', name: 'Retry selected (1)' } },
];

describe('WP-314m journey items on a fake page', () => {
  it('WP-314m AC5 goto fails on an error answer for the page, naming the status only', async () => {
    const clock = { t: 0 };
    const { page } = fakePage({ [ERRORS]: errorsScreen() }, clock, { [ERRORS]: 500 });
    expect(await runJourney(journeyEnv(page, clock), [{ goto: { screen: 'errors' } }])).toBe(
      'item 1 (goto): the page answered HTTP 500',
    );
    const missing = fakePage({}, clock, { '/t/holdout-1/runs': 404 });
    expect(await runJourney(journeyEnv(missing.page, clock), [{ goto: { screen: 'runs' } }])).toBe(
      'item 1 (goto): the page answered HTTP 404',
    );
  });

  it('WP-314m AC5 audit refuses a page without a main landmark with text, so it never passes vacuously', async () => {
    const clock = { t: 0 };
    const { page } = fakePage({ [ERRORS]: errorsScreen() }, clock, {}, new Set([ERRORS]));
    expect(
      await runJourney(journeyEnv(page, clock), [{ goto: { screen: 'errors' } }, { audit: {} }]),
    ).toBe('item 2 (audit): the page has no main landmark or open dialog with text to audit');
  });

  it('CR-037 section 10 AC3 audit runs while a modal dialog hides the main landmark, and passes without serious issues', async () => {
    const clock = { t: 0 };
    const { page, setAudit } = fakePage(
      { [ERRORS]: errorsScreen() },
      clock,
      {},
      new Set([ERRORS]),
      new Set([ERRORS]),
    );
    let audits = 0;
    const counted: ConsolePage = {
      ...page,
      audit: async () => {
        audits++;
        return page.audit();
      },
    };
    setAudit([{ id: 'region', impact: 'moderate', nodes: 2 }]);
    const journey: JourneyItem[] = [{ goto: { screen: 'errors' } }, { audit: {} }];
    expect(await runJourney(journeyEnv(counted, clock), journey)).toBeUndefined();
    expect(audits).toBe(1);
    // A page with neither a main landmark nor an open dialog with text still fails, unaudited.
    const empty = fakePage({ [ERRORS]: errorsScreen() }, clock, {}, new Set([ERRORS]));
    expect(await runJourney(journeyEnv(empty.page, clock), journey)).toBe(
      'item 2 (audit): the page has no main landmark or open dialog with text to audit',
    );
  });

  it('CR-037 section 3 Q-668 AC5 a failed audit ends the journey: the next item does not run', async () => {
    const clock = { t: 0 };
    const { page, log, setAudit } = fakePage(
      { [ERRORS]: errorsScreen() },
      clock,
      {},
      new Set(),
      new Set([ERRORS]),
    );
    setAudit([{ id: 'aria-dialog-name', impact: 'serious', nodes: 1 }]);
    const symptom = await runJourney(journeyEnv(page, clock), [
      { goto: { screen: 'errors' } },
      { audit: {} },
      { click: { role: 'button', name: 'Retry selected (1)' } },
    ]);
    expect(symptom).toBe(
      'item 2 (audit): audit found serious or critical violations: aria-dialog-name (1 node)',
    );
    expect(log.some((l) => l.startsWith('click'))).toBe(false);
  });

  it('WP-314m AC1 the retry journey opens Errors, sees one row, selects it and presses Retry', async () => {
    const clock = { t: 0 };
    const { page, log } = fakePage({ [ERRORS]: errorsScreen() }, clock);
    expect(await runJourney(journeyEnv(page, clock), retryJourney)).toBeUndefined();
    expect(log).toEqual([`goto ${ERRORS}`, 'check Select broken.edi', 'click Retry selected (1)']);
  });

  it('WP-314m AC1 each item waits up to 10 s for its element (lists refresh every 5 s)', async () => {
    const clock = { t: 0 };
    const screen = errorsScreen();
    (screen[1] as El).from = 6_000;
    const { page } = fakePage({ [ERRORS]: screen }, clock);
    expect(await runJourney(journeyEnv(page, clock), retryJourney)).toBeUndefined();
    const lateClock = { t: 0 };
    const tooLate = errorsScreen();
    (tooLate[1] as El).from = 11_000;
    const slow = fakePage({ [ERRORS]: tooLate }, lateClock);
    expect(await runJourney(journeyEnv(slow.page, lateClock), retryJourney)).toBe(
      'item 2 (see): row "*broken.edi*" not seen within 10 s (found 0, expected 1)',
    );
  });

  it('WP-314m AC1 a click needs exactly one matching element and names what it looked for', async () => {
    const clock = { t: 0 };
    const screen = [...errorsScreen(), { role: 'button', name: 'Retry selected (1)' }];
    const { page } = fakePage({ [ERRORS]: screen }, clock);
    expect(await runJourney(journeyEnv(page, clock), retryJourney)).toBe(
      'item 4 (click): found 2 of button "Retry selected (1)" within 10 s, expected 1',
    );
  });

  it('WP-314m AC2 notSee passes when the role hides the button, and fails when it shows', async () => {
    const clock = { t: 0 };
    const viewer = errorsScreen().filter((e) => e.role !== 'button');
    const notSee: JourneyItem[] = [
      { goto: { screen: 'errors' } },
      { notSee: { role: 'button', name: 'Retry*' } },
    ];
    const hidden = fakePage({ [ERRORS]: viewer }, clock);
    expect(await runJourney(journeyEnv(hidden.page, clock), notSee)).toBeUndefined();
    const shown = fakePage({ [ERRORS]: errorsScreen() }, { t: 0 });
    expect(await runJourney(journeyEnv(shown.page, { t: 0 }), notSee)).toBe(
      'item 2 (notSee): button "Retry*" still seen after 10 s (found 1)',
    );
  });

  it('WP-314m AC2 notSee waits for an element that is going away; see and notSee take a count', async () => {
    const clock = { t: 0 };
    const screen = errorsScreen({ retry: { until: 4_000 } });
    const { page } = fakePage({ [ERRORS]: screen }, clock);
    const journey: JourneyItem[] = [
      { goto: { screen: 'errors' } },
      { notSee: { role: 'button', name: 'Retry selected (1)' } },
      { see: { role: 'link', name: '*', count: 2 } },
      { notSee: { role: 'link', name: '*', count: 3 } },
    ];
    expect(await runJourney(journeyEnv(page, clock), journey)).toBeUndefined();
  });

  it('WP-314m AC3 goto item resolves the mapping by code to the mapping studio path', async () => {
    const clock = { t: 0 };
    const studio = `/t/holdout-1/config/mappings/${IDS.mapping}`;
    const { page, log } = fakePage(
      { [studio]: [{ role: 'button', name: 'Publish', tabbable: true }] },
      clock,
    );
    const asked: string[] = [];
    const env = journeyEnv(page, clock, {
      itemId: async (type, code) => {
        asked.push(`${type} ${code}`);
        return IDS.mapping;
      },
    });
    const journey: JourneyItem[] = [
      { goto: { item: { type: 'mapping', code: 'ORDERS-JSON' } } },
      { click: { role: 'button', name: 'Publish' } },
    ];
    expect(await runJourney(env, journey)).toBeUndefined();
    expect(asked).toEqual(['mapping ORDERS-JSON']);
    expect(log).toEqual([`goto ${studio}`, 'click Publish']);
  });

  it('WP-314m goto resolves screens, every item type and traces under /t/<slug>', async () => {
    const env = journeyEnv(fakePage({}, { t: 0 }).page, { t: 0 });
    expect(await pathOf(env, { screen: 'dashboard' })).toBe('/t/holdout-1');
    expect(await pathOf(env, { screen: 'config/code-lists' })).toBe(
      '/t/holdout-1/config/code-lists',
    );
    for (const [type, segment] of [
      ['partner', 'partners'],
      ['channel', 'channels'],
      ['route', 'routes'],
      ['translation', 'translations'],
      ['grammar', 'grammars'],
      ['mapping', 'mappings'],
      ['code-list', 'code-lists'],
    ] as const) {
      expect(await pathOf(env, { item: { type, code: 'X' } })).toBe(
        `/t/holdout-1/config/${segment}/${IDS.mapping}`,
      );
    }
    expect(await pathOf(env, { trace: { match: { kind: 'file' } } })).toBe(
      `/t/holdout-1/trace/${IDS.artifact}`,
    );
  });

  it('WP-314m AC4 with input keyboard, click reaches the button with Tab and activates it with Enter', async () => {
    const clock = { t: 0 };
    const { page, log } = fakePage({ [ERRORS]: errorsScreen() }, clock);
    const keyboardJourney: JourneyItem[] = [
      { goto: { screen: 'errors' } },
      { click: { role: 'checkbox', name: 'Select broken.edi' } },
      { click: { role: 'button', name: 'Retry selected (1)' } },
    ];
    expect(
      await runJourney(journeyEnv(page, clock, { keyboard: true }), keyboardJourney),
    ).toBeUndefined();
    expect(log).toEqual([
      `goto ${ERRORS}`,
      'press Space on Select broken.edi',
      'press Enter on Retry selected (1)',
    ]);
  });

  it('WP-314m AC4 a control out of the Tab order fails with the item number, role and name', async () => {
    const clock = { t: 0 };
    const { page, log } = fakePage(
      { [ERRORS]: errorsScreen({ retry: { tabbable: false } }) },
      clock,
    );
    const symptom = await runJourney(journeyEnv(page, clock, { keyboard: true }), retryJourney);
    expect(symptom).toBe(
      'item 4 (click): button "Retry selected (1)" cannot be reached with Tab or Shift+Tab',
    );
    expect(log.some((l) => l.startsWith('press Enter'))).toBe(false);
  });

  it('WP-314m AC4 keyboard search goes forward with Tab, then back with Shift+Tab, and ends', async () => {
    const clock = { t: 0 };
    const { page } = fakePage({ [ERRORS]: errorsScreen() }, clock);
    await page.goto(ERRORS);
    const pressed: string[] = [];
    const counting: ConsolePage = {
      ...page,
      press: async (key) => {
        pressed.push(key);
        await page.press(key);
      },
    };
    expect(await reachByKeyboard(counting, { role: 'button', name: 'Retry selected (1)' })).toBe(
      true,
    );
    expect(pressed).toEqual(['Tab', 'Tab', 'Tab']);
    pressed.length = 0;
    expect(await reachByKeyboard(counting, { role: 'button', name: 'Missing' })).toBe(false);
    // Round once each way: 4 tabbable elements plus the page itself.
    expect(pressed.filter((k) => k === 'Tab')).toHaveLength(5);
    expect(pressed.filter((k) => k === 'Shift+Tab')).toHaveLength(5);
  });

  it('WP-314m AC5 audit passes without serious issues and fails naming rule ids and counts only', async () => {
    const clock = { t: 0 };
    const { page, setAudit } = fakePage({ [ERRORS]: errorsScreen() }, clock);
    const journey: JourneyItem[] = [{ goto: { screen: 'errors' } }, { audit: {} }];
    setAudit([
      { id: 'region', impact: 'moderate', nodes: 4 },
      { id: 'heading-order', impact: 'minor', nodes: 1 },
    ]);
    expect(await runJourney(journeyEnv(page, clock), journey)).toBeUndefined();
    setAudit([
      { id: 'region', impact: 'moderate', nodes: 4 },
      { id: 'label', impact: 'critical', nodes: 1 },
      { id: 'color-contrast', impact: 'serious', nodes: 3 },
    ]);
    expect(await runJourney(journeyEnv(page, clock), journey)).toBe(
      'item 2 (audit): audit found serious or critical violations: color-contrast (3 nodes), label (1 node)',
    );
  });

  it('WP-314m AC7 symptoms hold no page text, field values, URLs or ids', async () => {
    const clock = { t: 0 };
    const screen: El[] = [
      ...errorsScreen(),
      { role: 'textbox', name: 'Reason', label: 'Reason' },
      { role: 'textbox', name: 'Reason', label: 'Reason' },
    ];
    const { page } = fakePage({ [ERRORS]: screen }, clock);
    const failing: JourneyItem[][] = [
      [{ goto: { screen: 'errors' } }, { fill: { label: 'Reason', text: FIELD_VALUE } }],
      [{ goto: { item: { type: 'mapping', code: 'M' } } }, { see: { role: 'row', name: 'x' } }],
      [{ goto: { screen: 'errors' } }, { select: { label: 'Missing', option: 'A' } }],
    ];
    const throwing: ConsolePage = {
      ...page,
      fill: async () => {
        throw new Error(`${PAGE_TEXT} ${FIELD_VALUE} http://127.0.0.1/t/x/trace/${IDS.artifact}`);
      },
    };
    const symptoms: string[] = [];
    for (const journey of failing) {
      symptoms.push(String(await runJourney(journeyEnv(throwing, clock), journey)));
    }
    const single = fakePage({ [ERRORS]: [{ role: 'textbox', name: 'R', label: 'Reason' }] }, clock);
    symptoms.push(
      String(
        await runJourney(
          journeyEnv({ ...single.page, fill: throwing.fill }, clock),
          failing[0] as JourneyItem[],
        ),
      ),
    );
    expect(symptoms).toEqual([
      'item 2 (fill): found 2 of field labelled "Reason" within 10 s, expected 1',
      'item 2 (see): row "x" not seen within 10 s (found 0, expected at least 1)',
      'item 2 (select): found 0 of field labelled "Missing" within 10 s, expected 1',
      'item 2 (fill): filling the field labelled "Reason" failed',
    ]);
    const all = symptoms.join('\n');
    expect(all).not.toContain(PAGE_TEXT);
    expect(all).not.toContain(FIELD_VALUE);
    expect(all).not.toMatch(/https?:|[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});

/** A session whose GraphQL answers are canned, by the query's list field. */
function fakeSession(data: Record<string, unknown>, over: Partial<Session> = {}): Session {
  return {
    tenantId: 't',
    tenantSlug: 'holdout-1',
    apiBase: 'http://127.0.0.1:1',
    outboundChannels: [],
    async drop() {},
    async outbound() {
      return [];
    },
    async artifacts() {
      return [
        {
          id: IDS.artifact,
          kind: 'file',
          direction: 'in',
          status: 'error',
          stage: 'parsed',
          ackState: 'none',
          filename: 'a.edi',
        },
        {
          id: 'other',
          kind: 'file',
          direction: 'out',
          status: 'ok',
          stage: 'sent',
          ackState: 'none',
          filename: 'b.json',
        },
      ];
    },
    async graphql(_role: Role, _query: string): Promise<GraphqlAnswer> {
      return { data, errors: [] };
    },
    async close() {},
    ...over,
  };
}

describe('WP-314m config items and traces', () => {
  it('WP-314m goto item finds each type by its code, grammars and translations by bundle key (SPEC-Q-580)', async () => {
    const session = fakeSession({
      partners: { edges: [{ node: { id: 'p1', code: 'RETAILCO' } }] },
      mappings: [{ id: 'm1', code: 'ORDERS-JSON' }],
      grammars: [
        { id: 'g-shared', editype: 'EDIFACT', messageType: 'ORDERS', version: 1, shared: true },
        { id: 'g1', editype: 'EDIFACT', messageType: 'ORDERS', version: 1, shared: false },
      ],
      translationRules: [
        {
          id: 'r1',
          fromEditype: 'EDIFACT',
          fromMessageType: 'ORDERS',
          alt: '',
          fromPartner: { code: 'RETAILCO' },
          fromGroup: null,
          toPartner: null,
          toGroup: null,
        },
      ],
    });
    expect(await itemIdOf(session, 'partner', 'RETAILCO')).toBe('p1');
    expect(await itemIdOf(session, 'mapping', 'ORDERS-JSON')).toBe('m1');
    expect(await itemIdOf(session, 'grammar', 'edifact/ORDERS/1')).toBe('g1');
    expect(await itemIdOf(session, 'translation', 'edifact/ORDERS//RETAILCO/*/*/*')).toBe('r1');
    await expect(itemIdOf(session, 'mapping', 'NOPE')).rejects.toThrow(
      '0 mappings with code NOPE, expected 1',
    );
    const refused = fakeSession({}, { graphql: async () => ({ errors: ['FORBIDDEN'] }) });
    await expect(itemIdOf(refused, 'route', 'R')).rejects.toThrow(
      'reading the routes failed (FORBIDDEN)',
    );
  });

  it('WP-314m goto trace takes the one matching artifact; any other count fails without ids', async () => {
    const session = fakeSession({});
    const asIs = (m: Record<string, string | undefined>) => m;
    expect(await artifactIdOf(session, { direction: 'in' }, asIs)).toBe(IDS.artifact);
    await expect(artifactIdOf(session, { kind: 'file' }, asIs)).rejects.toThrow(
      '2 artifacts match kind=file, expected 1',
    );
  });
});

/** Fake pages for consoleRunner: record the context each journey got. */
function recordingPages(screens: Record<string, El[]>) {
  const contexts: { theme: string; role: Role; signInPath: string; baseUrl: string }[] = [];
  const clock = { t: 0 };
  const open: PageOpener = async (context, use) => {
    contexts.push(context);
    return use(fakePage(screens, clock).page);
  };
  return { contexts, pages: { open, close: async () => {} } };
}

describe('WP-314m console runner', () => {
  it('WP-314m AC6 theme dark and the role reach the page; one console server per scenario on its API', async () => {
    const { contexts, pages } = recordingPages({ [ERRORS]: errorsScreen() });
    const servers: string[] = [];
    let closed = 0;
    const runner = consoleRunner({
      env: {},
      pages,
      startServer: async ({ apiUrl }) => {
        servers.push(apiUrl);
        return {
          base: 'http://127.0.0.1:2',
          close: async () => {
            closed++;
          },
        };
      },
    });
    const scenario = runner.open(fakeSession({}));
    const run = {
      resolve: (m: Record<string, string | undefined>) => m,
      now: () => 0,
      sleep: async () => {},
    };
    const step = (over: Record<string, unknown>) => ({
      do: 'console' as const,
      journey: [{ goto: { screen: 'errors' as const } }, { audit: {} }],
      ...over,
    });
    expect(await scenario.journey(step({ as: 'viewer', theme: 'dark' }), run)).toBeUndefined();
    expect(await scenario.journey(step({}), run)).toBeUndefined();
    await scenario.close();
    expect(servers).toEqual(['http://127.0.0.1:1/graphql']);
    expect(closed).toBe(1);
    expect(contexts.map((c) => [c.theme, c.role, c.signInPath])).toEqual([
      ['dark', 'viewer', '/t/holdout-1'],
      ['light', 'admin', '/t/holdout-1'],
    ]);
  });

  it('WP-314m a console that cannot start or a target without one fails the step, never passes', async () => {
    const { pages } = recordingPages({});
    const run = {
      resolve: (m: Record<string, string | undefined>) => m,
      now: () => 0,
      sleep: async () => {},
    };
    const step = { do: 'console' as const, journey: [{ audit: {} }] };
    const failing = consoleRunner({
      env: {},
      pages,
      startServer: async () => {
        throw new Error('boom /secret/path');
      },
    });
    expect(await failing.open(fakeSession({})).journey(step, run)).toBe(
      'the console server did not start',
    );
    const noConsole = { ...fakeSession({}), tenantSlug: undefined };
    expect(await failing.open(noConsole).journey(step, run)).toBe(
      'the console is not available on this target',
    );
    const crashing = consoleRunner({
      env: {},
      pages: {
        open: async () => {
          throw new Error('browser gone');
        },
        close: async () => {},
      },
      startServer: async () => ({ base: 'http://127.0.0.1:2', close: async () => {} }),
    });
    expect(await crashing.open(fakeSession({})).journey(step, run)).toBe(
      'the browser could not run the journey',
    );
  });

  it('WP-314m the runner runs console steps, reports item and step numbers, and stops the console', async () => {
    expect(FEATURES['step console']).toBe(true);
    const root = await tempRoot();
    await writeScenario(
      root,
      'console-retry',
      v2({
        set: 'C',
        steps: [
          {
            do: 'console',
            as: 'operator',
            journey: [
              { goto: { screen: 'errors' } },
              { click: { role: 'button', name: 'Missing' } },
            ],
          },
        ],
        expect: {},
      }),
    );
    const [scenario] = await loadScenarios(root, 'C');
    if (scenario === undefined) throw new Error('no scenario');
    expect(unsupported(scenario.manifest)).toEqual([]);
    const events: string[] = [];
    const { pages } = recordingPages({});
    const runner: ConsoleRunner = consoleRunner({
      env: {},
      pages,
      startServer: async () => {
        events.push('console started');
        return {
          base: 'http://127.0.0.1:2',
          close: async () => void events.push('console stopped'),
        };
      },
    });
    const target = fakeTarget();
    const slugged = {
      ...target,
      open: async (setup: Parameters<typeof target.open>[0]) => ({
        ...(await target.open(setup)),
        tenantSlug: 'holdout-1',
        apiBase: 'http://127.0.0.1:1',
      }),
    };
    let t = 0;
    const result = await runScenario(slugged, scenario, {
      console: runner,
      clock: { now: () => new Date(t) },
      sleep: async (ms) => {
        t += ms;
      },
    });
    expect(result).toMatchObject({
      passed: false,
      step: 1,
      symptoms: [
        'step 1 (console): item 2 (click): found 0 of button "Missing" within 10 s, expected 1',
      ],
    });
    expect(events).toEqual(['console started', 'console stopped']);
    // Without a console runner the step fails, it never passes.
    const bare = await runScenario(slugged, scenario, {
      clock: { now: () => new Date(t) },
      sleep: async (ms) => {
        t += ms;
      },
    });
    expect(bare.symptoms[0]).toBe('step 1 (console): the console is not available on this target');
  });

  it('CR-037 section 3 Q-668 AC5 a failed audit fails the scenario naming the audit item; no later item or step runs', async () => {
    const root = await tempRoot();
    await writeScenario(
      root,
      'console-audit',
      v2({
        set: 'C',
        steps: [
          {
            do: 'console',
            journey: [
              { goto: { screen: 'errors' } },
              { audit: {} },
              { click: { role: 'button', name: 'Retry selected (1)' } },
            ],
          },
          { do: 'console', journey: [{ goto: { screen: 'errors' } }] },
        ],
        expect: {},
      }),
    );
    const [scenario] = await loadScenarios(root, 'C');
    if (scenario === undefined) throw new Error('no scenario');
    const logs: string[][] = [];
    const pages: PageOpener = async (_context, use) => {
      const fake = fakePage({ [ERRORS]: errorsScreen() }, { t: 0 });
      fake.setAudit([{ id: 'color-contrast', impact: 'serious', nodes: 2 }]);
      logs.push(fake.log);
      return use(fake.page);
    };
    const runner = consoleRunner({
      env: {},
      pages: { open: pages, close: async () => {} },
      startServer: async () => ({ base: 'http://127.0.0.1:2', close: async () => {} }),
    });
    const target = fakeTarget();
    const slugged = {
      ...target,
      open: async (setup: Parameters<typeof target.open>[0]) => ({
        ...(await target.open(setup)),
        tenantSlug: 'holdout-1',
        apiBase: 'http://127.0.0.1:1',
      }),
    };
    let t = 0;
    const result = await runScenario(slugged, scenario, {
      console: runner,
      clock: { now: () => new Date(t) },
      sleep: async (ms) => {
        t += ms;
      },
    });
    expect(result).toMatchObject({
      passed: false,
      step: 1,
      symptoms: [
        'step 1 (console): item 2 (audit): audit found serious or critical violations: color-contrast (2 nodes)',
      ],
    });
    // The click after the audit never ran, and the second console step never opened a page.
    expect(logs).toEqual([[`goto ${ERRORS}`]]);
  });
});

describe('WP-314m console server', () => {
  it('WP-314m the console server gets the scenario API, the stack OIDC issuer and a session secret, nothing else', () => {
    const env = consoleEnv(
      {
        apiUrl: 'http://127.0.0.1:4100/graphql',
        env: {
          PATH: '/bin',
          SPUR_OIDC_ISSUER: 'http://127.0.0.1:8181/spur-local',
          SPUR_DATABASE_URL: 'postgres://spur_app:pw@127.0.0.1/spur',
          SPUR_S3_ENDPOINT: 'http://127.0.0.1:7070',
        },
      },
      5555,
    );
    expect(env).toMatchObject({
      NODE_ENV: 'production',
      APP_URL: 'http://127.0.0.1:5555',
      SPUR_API_URL: 'http://127.0.0.1:4100/graphql',
      OIDC_ISSUER: 'http://127.0.0.1:8181/spur-local',
      SPUR_S3_ENDPOINT: 'http://127.0.0.1:7070',
    });
    expect(env.SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(env).not.toHaveProperty('SPUR_DATABASE_URL');
    expect(consoleEnv({ apiUrl: 'x', env: {} }, 1).OIDC_ISSUER).toBe(
      'http://localhost:8080/spur-local',
    );
  });

  it('WP-314m an unbuilt web app is a setup failure naming the build command', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spur-holdout-web-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await expect(startConsoleServer({ apiUrl: 'x', env: {}, dir })).rejects.toThrow(
      'the web console is not built',
    );
  });

  /** A "built web app" whose `next start` listens on its port and never answers a request. */
  async function silentWebApp(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'spur-holdout-web-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, '.next'), { recursive: true });
    await writeFile(join(dir, '.next', 'BUILD_ID'), 'b717');
    await writeFile(join(dir, 'package.json'), '{"name":"silent-web","private":true}');
    const bin = join(dir, 'node_modules', 'next', 'dist', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(dir, 'node_modules', 'next', 'package.json'), '{"name":"next"}');
    await writeFile(
      join(bin, 'next.js'),
      [
        "const { createServer } = require('node:net');",
        "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
        '// Takes each connection and never writes to it.',
        'const held = [];',
        "createServer((socket) => held.push(socket)).listen(port, '127.0.0.1');",
        '// Never outlives a test that went wrong.',
        'setTimeout(() => process.exit(0), 30_000);',
      ].join('\n'),
    );
    return dir;
  }

  it('WP-717 AC3 a console server that never answers fails readiness within the configured deadline', async () => {
    const dir = await silentWebApp();
    const started = performance.now();
    await expect(startConsoleServer({ apiUrl: 'x', env: {}, dir, startMs: 1_500 })).rejects.toThrow(
      'the console server did not start in time',
    );
    // The deadline, plus one bounded readiness request and the stop at most.
    expect(performance.now() - started).toBeLessThan(8_000);
  });

  it('WP-717 AC3 a console server that fails to spawn rejects at once', async () => {
    const dir = await silentWebApp();
    const started = performance.now();
    await expect(
      startConsoleServer({
        apiUrl: 'x',
        env: {},
        dir,
        startMs: 60_000,
        node: join(dir, 'no-such-node'),
      }),
    ).rejects.toThrow('the console server could not be started');
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('WP-314m each role signs in as its seeded user (packages/db seed, mock-oauth2-server)', () => {
    expect(seededUser('operator')).toEqual({
      sub: '00000000-0000-4000-8000-00000000a003',
      email: 'operator@spur.local',
      name: 'Local Operator',
    });
    expect(seededUser('viewer').email).toBe('viewer@spur.local');
  });
});

describe('WP-314m console servers on interrupt', () => {
  it('WP-314m closing the runner stops every console server still open, and starts no more', async () => {
    const { pages } = recordingPages({ [ERRORS]: errorsScreen() });
    let started = 0;
    const stopped: number[] = [];
    let pagesClosed = false;
    const runner = consoleRunner({
      env: {},
      pages: {
        ...pages,
        close: async () => {
          pagesClosed = true;
        },
      },
      startServer: async () => {
        const n = ++started;
        return {
          base: `http://127.0.0.1:${n}`,
          close: async () => void stopped.push(n),
        };
      },
    });
    const run = {
      resolve: (m: Record<string, string | undefined>) => m,
      now: () => 0,
      sleep: async () => {},
    };
    const step = { do: 'console' as const, journey: [{ goto: { screen: 'errors' as const } }] };
    const first = runner.open(fakeSession({}));
    const second = runner.open(fakeSession({}));
    const done = runner.open(fakeSession({}));
    for (const scenario of [first, second, done]) {
      expect(await scenario.journey(step, run)).toBeUndefined();
    }
    // One scenario ended normally; the other two are cut off by Ctrl-C (runScenario never closes them).
    await done.close();
    expect(stopped).toEqual([3]);
    await runner.close();
    expect(stopped.sort()).toEqual([1, 2, 3]);
    expect(pagesClosed).toBe(true);
    // Closing a scenario after the runner, or the runner again, stops nothing twice.
    await first.close();
    await runner.close();
    expect(stopped).toHaveLength(3);
    expect(await runner.open(fakeSession({})).journey(step, run)).toBe(
      'the run was interrupted before the journey started',
    );
    expect(started).toBe(3);
  });
});

describe('WP-314m scenario API environment', () => {
  it('WP-314m each scenario API loads the web build manifest unless the environment names one', () => {
    const yes = () => true;
    expect(scenarioStackEnv({ PATH: '/bin' }, '/stub', '/web/m.json', yes, '/mcp/m.json')).toEqual({
      PATH: '/bin',
      SPUR_AS2_STUB_DIR: '/stub',
      SPUR_PERSISTED_DOCUMENTS: '/web/m.json',
      // WP-837b: the MCP server's manifest too, for `mcp` steps.
      SPUR_MCP_PERSISTED_DOCUMENTS: '/mcp/m.json',
    });
    expect(
      scenarioStackEnv({ SPUR_MCP_PERSISTED_DOCUMENTS: '/m.json' }, '/s', '/w.json', yes)
        .SPUR_MCP_PERSISTED_DOCUMENTS,
    ).toBe('/m.json');
    expect(
      scenarioStackEnv({ SPUR_PERSISTED_DOCUMENTS: '/mine.json' }, '/stub', '/web/m.json', yes)
        .SPUR_PERSISTED_DOCUMENTS,
    ).toBe('/mine.json');
    // An unbuilt console has no manifest: the API starts without one.
    expect(scenarioStackEnv({}, '/stub', '/web/m.json', () => false)).not.toHaveProperty(
      'SPUR_PERSISTED_DOCUMENTS',
    );
    expect(webManifest('/w')).toBe('/w/src/gql/persisted-documents.json');
  });
});
