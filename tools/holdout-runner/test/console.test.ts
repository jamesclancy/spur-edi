import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { readManifest, startBridge, withDocumentText } from '../src/console/bridge.ts';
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
import { consoleEnv, startConsoleServer } from '../src/console/server.ts';
import { FEATURES, unsupported } from '../src/features.ts';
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

function fakePage(screens: Record<string, El[]>, clock: { t: number }) {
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
    },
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

  it('WP-314m each role signs in as its seeded user (packages/db seed, mock-oauth2-server)', () => {
    expect(seededUser('operator')).toEqual({
      sub: '00000000-0000-4000-8000-00000000a003',
      email: 'operator@spur.local',
      name: 'Local Operator',
    });
    expect(seededUser('viewer').email).toBe('viewer@spur.local');
  });
});

describe('WP-314m document bridge (SPEC-Q-581)', () => {
  const documents = new Map([['sha256:abc', 'query Me { me { id } }']]);

  it('WP-314m a known document id becomes its text; anything else passes unchanged', () => {
    const replaced = withDocumentText(
      Buffer.from(JSON.stringify({ operationName: 'Me', variables: {}, documentId: 'sha256:abc' })),
      documents,
    );
    expect(JSON.parse(replaced.toString())).toEqual({
      operationName: 'Me',
      variables: {},
      query: 'query Me { me { id } }',
    });
    for (const body of [
      '{"documentId":"sha256:other"}',
      '{"query":"{ me { id } }"}',
      'not json',
      '[]',
    ]) {
      expect(withDocumentText(Buffer.from(body), documents).toString()).toBe(body);
    }
  });

  it('WP-314m the bridge forwards the console request with its auth and tenant headers', async () => {
    const seen: { headers: Record<string, unknown>; body: string }[] = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { 'content-type': 'application/graphql-response+json' });
        res.end('{"data":{"me":null}}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void upstream.close());
    const port = (upstream.address() as AddressInfo).port;
    const bridge = await startBridge(`http://127.0.0.1:${port}/graphql`, documents);
    onTestFinished(() => bridge.close());
    const response = await fetch(bridge.url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer token',
        'content-type': 'application/json',
        'x-spur-tenant': 'holdout-1',
        cookie: 'never-passed',
      },
      body: JSON.stringify({ documentId: 'sha256:abc' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/graphql-response+json');
    expect(await response.json()).toEqual({ data: { me: null } });
    expect(seen[0]?.headers).toMatchObject({
      authorization: 'Bearer token',
      'x-spur-tenant': 'holdout-1',
    });
    expect(seen[0]?.headers).not.toHaveProperty('cookie');
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ query: 'query Me { me { id } }' });
    upstream.close();
    const down = await fetch(bridge.url, { method: 'POST', body: '{}' });
    expect(down.status).toBe(502);
  });

  it('WP-314m the web manifest is read as document id to text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spur-holdout-manifest-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'm.json'), JSON.stringify({ 'sha256:abc': 'query A { a }' }));
    expect(await readManifest(join(dir, 'm.json'))).toEqual(
      new Map([['sha256:abc', 'query A { a }']]),
    );
    await writeFile(join(dir, 'bad.json'), JSON.stringify({ x: 1 }));
    await expect(readManifest(join(dir, 'bad.json'))).rejects.toThrow('no valid');
  });
});
