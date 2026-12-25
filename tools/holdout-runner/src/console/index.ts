// `console` steps (CR-037 section 10, WP-314m): per scenario, a console server on the scenario's
// own API (server.ts), started at its first journey and stopped with the scenario; per journey, a
// fresh browser context in the step's theme, signed in as the seeded user of the step's role
// (browser.ts), and the journey's items (journey.ts).
import { z } from 'zod';
import { describeMatch, matches, type Resolve } from '../checks.ts';
import type { Match } from '../manifest.ts';
import { type Role, type Session, SetupError } from '../target.ts';
import { type Browsers, browsers, playwrightPage, signIn } from './browser.ts';
import {
  type ConsolePage,
  type ConsoleStep,
  ITEM_WAIT_MS,
  type ItemType,
  JourneyFailure,
  runJourney,
} from './journey.ts';
import { type ConsoleServer, type ConsoleServerOptions, startConsoleServer } from './server.ts';

export type { ConsoleStep } from './journey.ts';

/** What a journey needs of the scenario besides its step. */
export interface JourneyRun {
  resolve: Resolve;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** The console of one scenario. */
export interface ConsoleScenario {
  /** Runs one `console` step; the symptom without the step prefix, or undefined. */
  journey(step: ConsoleStep, run: JourneyRun): Promise<string | undefined>;
  /** Stops the scenario's console server, if it started. */
  close(): Promise<void>;
}

/** Console journeys for a run: one browser, a console server per scenario. */
export interface ConsoleRunner {
  open(session: Session): ConsoleScenario;
  /** Closes the browser. */
  close(): Promise<void>;
}

/** Opens a page of a fresh context and runs `use` on it as `role` (tests pass fakes). */
export type PageOpener = (
  context: { baseUrl: string; theme: 'light' | 'dark'; role: Role; signInPath: string },
  use: (page: ConsolePage) => Promise<string | undefined>,
) => Promise<string | undefined>;

export interface ConsoleRunnerOptions {
  /** The runner's environment (OIDC issuer, S3 endpoint, PATH, Chromium path). */
  env: Record<string, string | undefined>;
  startServer?: (options: ConsoleServerOptions) => Promise<ConsoleServer>;
  /** Default: Chromium through Playwright, signed in through the stack's OIDC flow. */
  pages?: { open: PageOpener; close(): Promise<void> };
}

/** Chromium pages, each signed in as the role before the journey starts. */
export function chromiumPages(env: Record<string, string | undefined>): {
  open: PageOpener;
  close(): Promise<void>;
} {
  const chrome: Browsers = browsers(env);
  return {
    open: (context, use) =>
      chrome.withPage(context, async (page) => {
        try {
          await signIn(page, context.signInPath, context.role, ITEM_WAIT_MS);
        } catch {
          return `signing in as ${context.role} failed`;
        }
        return use(playwrightPage(page));
      }),
    close: () => chrome.close(),
  };
}

const idCode = z.array(z.object({ id: z.string(), code: z.string() }));
const ref = z.object({ code: z.string() }).nullish();

/** The list query of each config item type and how a row's code is read (bundle keys, Q-580). */
const ITEM_LISTS: Record<
  ItemType,
  { query: string; rows(data: Record<string, unknown>): { id: string; code: string }[] }
> = {
  partner: {
    query: 'query HoldoutConsolePartners { partners(first: 1000) { edges { node { id code } } } }',
    rows: (d) =>
      z
        .object({
          edges: z.array(z.object({ node: z.object({ id: z.string(), code: z.string() }) })),
        })
        .parse(d.partners)
        .edges.map((e) => e.node),
  },
  channel: {
    query: 'query HoldoutConsoleChannels { channels { id code } }',
    rows: (d) => idCode.parse(d.channels),
  },
  route: {
    query: 'query HoldoutConsoleRoutes { routes { id code } }',
    rows: (d) => idCode.parse(d.routes),
  },
  mapping: {
    query: 'query HoldoutConsoleMappings { mappings { id code } }',
    rows: (d) => idCode.parse(d.mappings),
  },
  'code-list': {
    query: 'query HoldoutConsoleCodeLists { codeLists { id code } }',
    rows: (d) => idCode.parse(d.codeLists),
  },
  // SPEC-Q-580: a grammar's code is its bundle key, `<editype>/<messageType>/<version>`, among the
  // tenant's own grammars (CR-037 section 14).
  grammar: {
    query: 'query HoldoutConsoleGrammars { grammars { id editype messageType version shared } }',
    rows: (d) =>
      z
        .array(
          z.object({
            id: z.string(),
            editype: z.string(),
            messageType: z.string(),
            version: z.number(),
            shared: z.boolean(),
          }),
        )
        .parse(d.grammars)
        .filter((g) => !g.shared)
        .map((g) => ({
          id: g.id,
          code: `${g.editype.toLowerCase()}/${g.messageType}/${g.version}`,
        })),
  },
  // SPEC-Q-580: a translation rule has no code; its code is the bundle's natural key,
  // `<editype>/<messageType>/<alt>/<fromPartner>/<fromGroup>/<toPartner>/<toGroup>`, `*` for none.
  translation: {
    query: `query HoldoutConsoleRules { translationRules {
      id fromEditype fromMessageType alt
      fromPartner { code } fromGroup { code } toPartner { code } toGroup { code }
    } }`,
    rows: (d) =>
      z
        .array(
          z.object({
            id: z.string(),
            fromEditype: z.string(),
            fromMessageType: z.string(),
            alt: z.string(),
            fromPartner: ref,
            fromGroup: ref,
            toPartner: ref,
            toGroup: ref,
          }),
        )
        .parse(d.translationRules)
        .map((r) => ({
          id: r.id,
          code: [
            r.fromEditype.toLowerCase(),
            r.fromMessageType,
            r.alt,
            r.fromPartner?.code ?? '*',
            r.fromGroup?.code ?? '*',
            r.toPartner?.code ?? '*',
            r.toGroup?.code ?? '*',
          ].join('/'),
        })),
  },
};

/** Finds a config item's id by type and code, as the tenant's admin. */
export async function itemIdOf(session: Session, type: ItemType, code: string): Promise<string> {
  const graphql = session.graphql;
  if (graphql === undefined) throw new JourneyFailure('the target cannot read the configuration');
  const list = ITEM_LISTS[type];
  const answer = await graphql.call(session, 'admin', list.query, {});
  let rows: { id: string; code: string }[];
  try {
    if (answer.errors.length > 0) throw new Error('errors');
    rows = list.rows((answer.data ?? {}) as Record<string, unknown>);
  } catch {
    const codes = [...new Set(answer.errors)].join(', ');
    throw new JourneyFailure(`reading the ${type}s failed (${codes || 'no data'})`);
  }
  const found = rows.filter((r) => r.code === code);
  if (found.length !== 1) {
    throw new JourneyFailure(`${found.length} ${type}s with code ${code}, expected 1`);
  }
  return (found[0] as { id: string }).id;
}

/** Finds the id of the one artifact a match finds (capture tokens resolved). */
export async function artifactIdOf(
  session: Session,
  match: Match,
  resolve: Resolve,
): Promise<string> {
  const found = (await session.artifacts()).filter((a) => matches(a, resolve(match)));
  const id = found[0]?.id;
  if (found.length !== 1 || id === undefined) {
    throw new JourneyFailure(`${found.length} artifacts match ${describeMatch(match)}, expected 1`);
  }
  return id;
}

/** The console runner of a run (WP-314m). */
export function consoleRunner(options: ConsoleRunnerOptions): ConsoleRunner {
  const pages = options.pages ?? chromiumPages(options.env);
  const start = options.startServer ?? startConsoleServer;
  /**
   * Stops of the console servers not stopped yet. On Ctrl-C the runner exits before each
   * scenario's cleanup, so `close` stops them all and no `next start` keeps its port (#304).
   */
  const live = new Set<() => Promise<void>>();
  let closed = false;
  return {
    open(session) {
      let server: Promise<ConsoleServer> | undefined;
      let stop: (() => Promise<void>) | undefined;
      return {
        async journey(step, run) {
          const slug = session.tenantSlug;
          if (session.apiBase === undefined || slug === undefined) {
            return 'the console is not available on this target';
          }
          if (server === undefined) {
            if (closed) return 'the run was interrupted before the journey started';
            const starting = start({ apiUrl: `${session.apiBase}/graphql`, env: options.env });
            server = starting;
            let stopping: Promise<void> | undefined;
            const once = (): Promise<void> => {
              stopping ??= (async () => {
                live.delete(once);
                const started = await starting.catch(() => undefined);
                await started?.close().catch(() => {});
              })();
              return stopping;
            };
            stop = once;
            live.add(once);
          }
          let base: string;
          try {
            base = (await server).base;
          } catch (error) {
            return error instanceof SetupError ? error.message : 'the console server did not start';
          }
          const role = step.as ?? 'admin';
          try {
            return await pages.open(
              {
                baseUrl: base,
                theme: step.theme ?? 'light',
                role,
                signInPath: `/t/${encodeURIComponent(slug)}`,
              },
              (page) =>
                runJourney(
                  {
                    page,
                    tenantSlug: slug,
                    keyboard: step.input === 'keyboard',
                    itemId: (type, code) => itemIdOf(session, type, code),
                    artifactId: (match) => artifactIdOf(session, match, run.resolve),
                    now: run.now,
                    sleep: run.sleep,
                  },
                  step.journey,
                ),
            );
          } catch {
            return 'the browser could not run the journey';
          }
        },
        async close() {
          await stop?.();
        },
      };
    },
    async close() {
      closed = true;
      await Promise.all([...live].map((s) => s()));
      await pages.close();
    },
  };
}
