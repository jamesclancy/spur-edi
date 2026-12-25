// Console journeys (CR-037 section 10, WP-314m): runs the items of one `console` step on a page,
// finding elements by accessible role and name, or by label, only: never by CSS selector or test
// id. The page is an interface, so the logic runs against Playwright (browser.ts) or a fake page
// in unit tests. Symptoms name the item number, its kind and the role and name or label it looked
// for, never page text, field values, URLs or accessibility node details (section 17 reporting
// rule, WP-314m AC7).
import { globToRegExp } from '../checks.ts';
import type { Step } from '../format2.ts';
import type { Match } from '../manifest.ts';

export type ConsoleStep = Extract<Step, { do: 'console' }>;
export type JourneyItem = ConsoleStep['journey'][number];

/** How an element is looked for: by role and accessible name, or by label. */
export type Query =
  | { role: string; name: string | RegExp /** The name as the manifest gives it. */; glob?: string }
  | { label: string };

/** One rule an audit found broken: its id, impact and how many nodes break it. */
export interface AuditViolation {
  id: string;
  impact: string | null | undefined;
  nodes: number;
}

/** What a journey does with the browser page; browser.ts implements it with Playwright. */
export interface ConsolePage {
  /**
   * Opens a path of the console (no origin); resolves to the HTTP status of the page's main
   * document, or undefined when the browser loaded none (a navigation within the page).
   */
  goto(path: string): Promise<number | undefined>;
  /**
   * Which parts of the page show text to assistive technology: a main landmark, as every console
   * screen has, and an open `dialog` or `alertdialog`. An open modal dialog hides the rest of the
   * page from the accessibility tree, main landmark included (WP-541).
   */
  content(): Promise<{ main: boolean; dialog: boolean }>;
  /** How many elements the query finds now. */
  count(query: Query): Promise<number>;
  /** Activates the one element with the pointer. */
  click(query: Query): Promise<void>;
  fill(query: Query, text: string): Promise<void>;
  /** Picks an option by its visible name. */
  select(query: Query, option: string): Promise<void>;
  setChecked(query: Query, checked: boolean): Promise<void>;
  /** Presses a key on whatever has focus (`Tab`, `Shift+Tab`, `Enter`, ...). */
  press(key: string): Promise<void>;
  /** True when the focused element is the one element the query finds. */
  focused(query: Query): Promise<boolean>;
  /** An opaque identity of the focused element, to see when Tab has gone round the page. */
  focusKey(): Promise<string>;
  /** Waits, at most `ms`, for the page to finish loading and its requests to settle. */
  settle(ms: number): Promise<void>;
  /** An automated WCAG 2.2 AA check of the current page (REQ-WEB-007). */
  audit(): Promise<AuditViolation[]>;
}

/** A journey's failure with its symptom, safe for the report. */
export class JourneyFailure extends Error {
  override readonly name = 'JourneyFailure';
}

export interface JourneyEnv {
  page: ConsolePage;
  /** The scenario tenant's slug: screens live under `/t/<slug>` (section 14). */
  tenantSlug: string;
  /** `true` for `input: keyboard` (REQ-WEB-007 full keyboard use). */
  keyboard: boolean;
  /** The id of a config item of the scenario's configuration, found by type and code. */
  itemId(type: ItemType, code: string): Promise<string>;
  /** The id of the one artifact the match finds. */
  artifactId(match: Match): Promise<string>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** How long each item waits for its element (CR-037 section 10: 10 seconds). */
  waitMs?: number;
  pollMs?: number;
}

export type ItemType = Extract<JourneyItem, { goto: unknown }>['goto'] extends infer G
  ? G extends { item: { type: infer T } }
    ? T
    : never
  : never;

/** CR-037 section 10: each journey item waits up to 10 seconds for its element. */
export const ITEM_WAIT_MS = 10_000;
/** Tab presses before a keyboard search gives up, also when focus never comes round. */
const MAX_TABS = 400;

/** The section 14 path segment of each config item type. */
const ITEM_PATHS: Record<ItemType, string> = {
  partner: 'partners',
  channel: 'channels',
  route: 'routes',
  translation: 'translations',
  grammar: 'grammars',
  mapping: 'mappings',
  'code-list': 'code-lists',
};

/** The kind of an item: its one key. */
export function kindOf(item: JourneyItem): string {
  return Object.keys(item)[0] as string;
}

/** `button "Retry"` or `field labelled "Reason"`: what an item looked for, as the manifest says. */
export function describeQuery(query: Query): string {
  if ('label' in query) return `field labelled "${query.label}"`;
  const name = typeof query.name === 'string' ? query.name : (query.glob ?? query.name.source);
  return `${query.role} "${name}"`;
}

/** The section 14 path of a screen, config item or trace under `/t/<slug>`. */
export async function pathOf(
  env: Pick<JourneyEnv, 'tenantSlug' | 'itemId' | 'artifactId'>,
  goto: Extract<JourneyItem, { goto: unknown }>['goto'],
): Promise<string> {
  const base = `/t/${encodeURIComponent(env.tenantSlug)}`;
  if ('screen' in goto) return goto.screen === 'dashboard' ? base : `${base}/${goto.screen}`;
  if ('item' in goto) {
    const id = await env.itemId(goto.item.type, goto.item.code);
    return `${base}/config/${ITEM_PATHS[goto.item.type]}/${encodeURIComponent(id)}`;
  }
  return `${base}/trace/${encodeURIComponent(await env.artifactId(goto.trace.match))}`;
}

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

/** Polls `test` until it is true or `ms` has passed; resolves to the last count it saw. */
async function poll(
  env: JourneyEnv,
  ms: number,
  read: () => Promise<number>,
  test: (n: number) => boolean,
): Promise<{ held: boolean; n: number }> {
  const end = env.now() + ms;
  const step = env.pollMs ?? 250;
  for (;;) {
    const n = await read();
    if (test(n)) return { held: true, n };
    if (env.now() >= end) return { held: false, n };
    await env.sleep(Math.min(step, Math.max(0, end - env.now())));
  }
}

/** Waits for exactly one element; a JourneyFailure names what was looked for and the count. */
async function one(env: JourneyEnv, query: Query): Promise<void> {
  const wait = env.waitMs ?? ITEM_WAIT_MS;
  const found = await poll(
    env,
    wait,
    () => env.page.count(query),
    (n) => n === 1,
  );
  if (!found.held) {
    throw new JourneyFailure(
      `found ${found.n} of ${describeQuery(query)} within ${seconds(wait)} s, expected 1`,
    );
  }
}

/**
 * Moves focus to the element with `Tab`, then `Shift+Tab`, only (REQ-WEB-007). Each direction
 * stops when focus comes back to an element it has seen, so it ends on every page.
 */
export async function reachByKeyboard(page: ConsolePage, query: Query): Promise<boolean> {
  if (await page.focused(query)) return true;
  for (const key of ['Tab', 'Shift+Tab']) {
    const seen = new Set<string>([await page.focusKey()]);
    for (let i = 0; i < MAX_TABS; i++) {
      await page.press(key);
      if (await page.focused(query)) return true;
      const at = await page.focusKey();
      if (seen.has(at)) break;
      seen.add(at);
    }
  }
  return false;
}

/** Roles a user toggles with Space; everything else is activated with Enter. */
const SPACE_ROLES = new Set(['checkbox', 'radio', 'switch']);

/** Runs a page action; any error it throws becomes a symptom naming the action only. */
async function act(what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof JourneyFailure) throw error;
    throw new JourneyFailure(`${what} failed`);
  }
}

const roleQuery = (q: { role: string; name: string }): Query => ({ role: q.role, name: q.name });
const globQuery = (q: { role: string; name: string }): Query =>
  /[*?]/.test(q.name)
    ? { role: q.role, name: globToRegExp(q.name), glob: q.name }
    : { role: q.role, name: q.name };

/** `found 2, expected 1` style counts of a see or notSee. */
const wanted = (count: number | undefined): string =>
  count === undefined ? 'at least 1' : String(count);

/** Runs one journey item; throws a JourneyFailure with its symptom. */
async function runItem(env: JourneyEnv, item: JourneyItem): Promise<void> {
  const { page } = env;
  const wait = env.waitMs ?? ITEM_WAIT_MS;
  if ('goto' in item) {
    let path = '';
    try {
      path = await pathOf(env, item.goto);
    } catch (error) {
      if (error instanceof JourneyFailure) throw error;
      throw new JourneyFailure('reading the stack failed');
    }
    let status: number | undefined;
    await act('opening the page', async () => {
      status = await page.goto(path);
    });
    // An error page is no screen: a journey or audit on it never passes (review of #304).
    if (status !== undefined && status >= 400) {
      throw new JourneyFailure(`the page answered HTTP ${status}`);
    }
    return;
  }
  if ('click' in item) {
    const query = roleQuery(item.click);
    await one(env, query);
    if (!env.keyboard) {
      await act(`activating ${describeQuery(query)}`, () => page.click(query));
      return;
    }
    let reached = false;
    await act('moving focus with Tab', async () => {
      reached = await reachByKeyboard(page, query);
    });
    if (!reached) {
      throw new JourneyFailure(`${describeQuery(query)} cannot be reached with Tab or Shift+Tab`);
    }
    const key = SPACE_ROLES.has(item.click.role) ? 'Space' : 'Enter';
    await act(`activating ${describeQuery(query)} with ${key}`, () => page.press(key));
    return;
  }
  if ('fill' in item) {
    const query: Query = { label: item.fill.label };
    await one(env, query);
    await act(`filling the ${describeQuery(query)}`, () => page.fill(query, item.fill.text));
    return;
  }
  if ('select' in item) {
    const query: Query = { label: item.select.label };
    await one(env, query);
    await act(`picking "${item.select.option}" in the ${describeQuery(query)}`, () =>
      page.select(query, item.select.option),
    );
    return;
  }
  if ('check' in item || 'uncheck' in item) {
    const on = 'check' in item;
    const query: Query = { label: on ? item.check.label : item.uncheck.label };
    await one(env, query);
    await act(`${on ? 'checking' : 'unchecking'} the ${describeQuery(query)}`, () =>
      page.setChecked(query, on),
    );
    return;
  }
  if ('press' in item) {
    await act(`pressing ${item.press}`, () => page.press(item.press));
    return;
  }
  if ('see' in item) {
    const { count } = item.see;
    const query = globQuery(item.see);
    const seen = await poll(
      env,
      wait,
      () => page.count(query),
      (n) => (count === undefined ? n >= 1 : n === count),
    );
    if (!seen.held) {
      throw new JourneyFailure(
        `${describeQuery(query)} not seen within ${seconds(wait)} s ` +
          `(found ${seen.n}, expected ${wanted(count)})`,
      );
    }
    return;
  }
  if ('notSee' in item) {
    const { count } = item.notSee;
    const query = globQuery(item.notSee);
    // An absence that holds only because the page has not rendered yet is no pass (CR-037
    // principles): the page settles first, then the element must be gone within the wait.
    await act('waiting for the page', () => page.settle(wait));
    const gone = await poll(
      env,
      wait,
      () => page.count(query),
      (n) => (count === undefined ? n === 0 : n !== count),
    );
    if (!gone.held) {
      throw new JourneyFailure(
        `${describeQuery(query)} still seen after ${seconds(wait)} s (found ${gone.n})`,
      );
    }
    return;
  }
  // `audit` (REQ-WEB-007): serious and critical violations fail, named by rule id and count only.
  await act('waiting for the page', () => page.settle(wait));
  // An empty or error page has nothing for axe to flag, so it would pass vacuously. A page with
  // an open modal dialog is audited whole: the dialog and whatever the dialog leaves exposed.
  let content = false;
  await act('reading the page', async () => {
    const found = await page.content();
    content = found.main || found.dialog;
  });
  if (!content) {
    throw new JourneyFailure('the page has no main landmark or open dialog with text to audit');
  }
  let violations: AuditViolation[] = [];
  await act('the accessibility audit', async () => {
    violations = await page.audit();
  });
  const blocking = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  if (blocking.length > 0) {
    const rules = blocking
      .map((v) => `${v.id} (${v.nodes} ${v.nodes === 1 ? 'node' : 'nodes'})`)
      .sort()
      .join(', ');
    throw new JourneyFailure(`audit found serious or critical violations: ${rules}`);
  }
}

/**
 * Runs the journey's items in order; the first failure ends it. Returns the symptom, without the
 * `step <n> (console):` prefix, or undefined when every item held.
 */
export async function runJourney(
  env: JourneyEnv,
  journey: readonly JourneyItem[],
): Promise<string | undefined> {
  for (const [i, item] of journey.entries()) {
    try {
      await runItem(env, item);
    } catch (error) {
      const symptom =
        error instanceof JourneyFailure ? error.message : 'unexpected error in the browser';
      return `item ${i + 1} (${kindOf(item)}): ${symptom}`;
    }
  }
  return undefined;
}
