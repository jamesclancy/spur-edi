import { ERROR_CODES } from '@spur/domain';
import { z } from 'zod';
import { screenForPath } from './nav';

/**
 * The console's one help link map (WP-910, Q-1123): screens, channel types and directions,
 * envelope editypes and error codes to pages and anchors of the guide the console serves under
 * `/docs` (app/docs/[[...path]]/route.ts). test/help-links.test.ts checks every target against the
 * built site's index.json.
 */
export const DOCS_BASE = '/docs';

export interface HelpTarget {
  /** The page's path in the built site, as index.json lists it, e.g. `channels/index.html`. */
  page: string;
  /** A heading or reference anchor on that page; the page top when left out. */
  anchor?: string;
  /** What the guide explains there, for the link's accessible name. */
  label: string;
}

export function helpHref(target: HelpTarget): string {
  const anchor = target.anchor === undefined ? '' : `#${target.anchor}`;
  return `${DOCS_BASE}/${target.page}${anchor}`;
}

const activity: HelpTarget = {
  page: 'concepts.html',
  anchor: 'artifacts-runs-and-traces',
  label: 'Artifacts, runs and traces',
};

// SPEC-Q-1220 (answered 2027-01-01, specs/questions/Q-1220.md): the guide has no page of its own
// for the Audit log and Alert rules screens yet, so they link the sections that describe them:
// roles and the audit trail in access management, and the overdue acknowledgement alerts. A
// backlog item writes both pages and repoints these two entries.
/** Screen path under /t/[tenant] (nav.ts `Screen.path`) to its guide page (WP-910 AC2). */
export const SCREEN_HELP: Readonly<Record<string, HelpTarget>> = {
  '': { ...activity, label: 'The dashboard and monitoring' },
  errors: {
    page: 'getting-started.html',
    anchor: 'when-something-goes-wrong',
    label: 'When something goes wrong',
  },
  inbound: activity,
  documents: activity,
  outbound: activity,
  trace: activity,
  runs: activity,
  'config/partners': {
    page: 'concepts.html',
    anchor: 'partners-and-identifiers',
    label: 'Partners and identifiers',
  },
  'config/channels': { page: 'channels/index.html', label: 'Channels' },
  'config/routes': { page: 'concepts.html', anchor: 'routes', label: 'Routes' },
  'config/translations': {
    page: 'concepts.html',
    anchor: 'translation-rules',
    label: 'Translation rules',
  },
  'config/grammars': { page: 'grammars/index.html', label: 'Getting grammars' },
  'config/mappings': { page: 'mappings/index.html', label: 'Mappings' },
  'config/code-lists': {
    page: 'mappings/recipes/code-lists/index.html',
    label: 'Code list lookups',
  },
  'config/counters': {
    page: 'envelopes.html',
    anchor: 'viewing-and-resetting-counters',
    label: 'Viewing and resetting counters',
  },
  'admin/users': { page: 'admin/access.html', label: 'Access management' },
  'admin/api-keys': { page: 'admin/access.html', anchor: 'api-keys', label: 'API keys' },
  'admin/bundles': {
    page: 'promotion.html',
    anchor: 'the-console-path',
    label: 'Configuration promotion',
  },
  'admin/audit': {
    page: 'admin/access.html',
    anchor: 'what-each-role-may-do',
    label: 'Who may change what',
  },
  'admin/alert-rules': {
    page: 'acknowledgements.html',
    anchor: 'overdue-acknowledgements',
    label: 'Alerts for overdue acknowledgements',
  },
  'admin/webhooks': { page: 'integrate/webhooks.html', label: 'Event webhooks' },
  'admin/sign-in': { page: 'admin/sign-in.html', label: 'Sign-in' },
};

/** Links inside a screen besides its header link (WP-910 deliverable 3). */
export const EXTRA_HELP = {
  newGrammar: { page: 'grammars/index.html', label: 'Getting grammars' },
  edifactImport: {
    page: 'grammars/edifact.html',
    anchor: 'step-2-import-the-directory-in-the-console',
    label: 'Importing a UN/EDIFACT directory',
  },
  mcpPayload: {
    page: 'integrate/mcp.html',
    anchor: 'payload-access',
    label: 'MCP payload access',
  },
} as const satisfies Record<string, HelpTarget>;

/** The partner form: the generated partner attributes reference. */
export const PARTNER_HELP: HelpTarget = {
  page: 'reference/partner-attributes.html',
  anchor: 'partner-attributes',
  label: 'Partner settings',
};

/**
 * The generated reference of a channel type and direction (REQ-WEB-009): one page per type,
 * `<type>-in` or `<type>-out` for the direction. A stored type no registered adapter knows
 * (`registered` false) has no page, so it links the channel settings overview.
 */
export function channelHelp(type: string, direction: 'IN' | 'OUT', registered = true): HelpTarget {
  const label = `${direction === 'IN' ? 'Inbound' : 'Outbound'} ${type} channel settings`;
  if (!registered) return { page: 'reference/index.html', anchor: 'channel-settings', label };
  return {
    page: `reference/channels/${type}.html`,
    anchor: `${type}-${direction.toLowerCase()}`,
    label,
  };
}

/** The generated envelope profile reference of one GraphQL `Editype`. */
export function envelopeHelp(editype: string): HelpTarget {
  return {
    page: 'reference/envelopes.html',
    anchor: editype.toLowerCase(),
    label: `${editype} envelope settings`,
  };
}

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);

/**
 * An error code's entry in the generated error reference (REQ-ENG-007). A code of the tenant's
 * own, from `ctx.fail`, is not in the catalogue, so it links the list.
 */
export function errorHelp(code: string): HelpTarget {
  return {
    page: 'reference/errors.html',
    anchor: KNOWN_CODES.has(code) ? code : 'error-codes',
    label: code,
  };
}

/**
 * The header help link for a path under /t/[tenant]: its screen, or for a deeper page (a
 * grammar's reference, a new-from-model flow) the nearest screen above it. None for a path
 * that is no screen.
 */
export function screenHelp(segments: readonly string[]): HelpTarget | undefined {
  for (let length = segments.length; length >= Math.min(1, segments.length); length -= 1) {
    const screen = screenForPath(segments.slice(0, length));
    if (screen !== undefined) return SCREEN_HELP[screen.path];
  }
  return undefined;
}

const docsIndexSchema = z.object({
  pages: z.array(z.object({ path: z.string(), anchors: z.array(z.string()) })),
});
export type DocsIndex = z.infer<typeof docsIndexSchema>;

/** The built site's index.json (tools/docs-site `SiteIndex`), validated. */
export function parseDocsIndex(value: unknown): DocsIndex {
  return docsIndexSchema.parse(value);
}

/** The targets whose page or anchor the index does not have, one line each. */
export function missingHelpTargets(targets: readonly HelpTarget[], index: DocsIndex): string[] {
  const pages = new Map(index.pages.map((p) => [p.path, new Set(p.anchors)]));
  const missing = targets.filter((t) => {
    const anchors = pages.get(t.page);
    return anchors === undefined || (t.anchor !== undefined && !anchors.has(t.anchor));
  });
  return [
    ...new Set(missing.map((t) => `${helpHref(t).slice(DOCS_BASE.length + 1)} (${t.label})`)),
  ];
}
