import { captionSteps } from './captions.ts';

// WP-1002 deliverables 2 and 3: the landing page's screenshots and clips, one entry each. The
// capture (capture.spec.ts) performs what each entry says on the local stack with the starter kit
// imported; the text here (alt text, captions, steps) is what the manifest records and what the
// landing source must use. Routes use `{tenant}` for the capture tenant's slug. Every name below is
// starter kit data: its partners, routes, mappings, grammars and sample files (WP-909).

export type Theme = 'light' | 'dark';
export type Role = 'admin' | 'operator' | 'viewer';

export interface Viewport {
  width: number;
  height: number;
}

/** WP-1002: stills at 1280 by 800; WP-1006: clips too (the 1024 by 640 fallback is gone). */
export const VIEWPORT: Viewport = { width: 1280, height: 800 };

export const THEMES: readonly Theme[] = ['light', 'dark'];

export interface ShotEntry {
  id: string;
  /** The console route the capture opens first. */
  route: string;
  /** What the capture does on that route before the picture, when anything. */
  reach?: string;
  /** What is on screen: the image's alt text. */
  alt: string;
  viewport: Viewport;
  themes: readonly Theme[];
  role: Role;
}

export interface ClipEntry {
  id: string;
  /** The route the clip's browser context opens on; recording starts there. */
  route: string;
  caption: string;
  /**
   * The text alternative: the steps the clip performs, in order. WP-1006: the first sentence of
   * each line of the clip's captions (docs/landing/captions/<id>.yaml).
   */
  steps: string[];
  viewport: Viewport;
  /** Each clip is recorded once, in the light theme, and serves both themes (Q-1162). */
  theme: 'light';
  role: Role;
}

/** The kit's CSV order file and the business reference of its first order. */
export const KIT_CSV_FILE = 'kit-orders.csv';
export const KIT_ORDER_REF = 'KN-1001';
export const KIT_ORDER_OUTPUT = `${KIT_ORDER_REF}.json`;

/**
 * WP-1006: the order the track-document clip is about, sent by the kit partner KIT-NORTH after
 * the stills are taken. It asks for forty of the kit item KIT-0100 where the buyer's earlier
 * order asked for four: the discrepancy the clip shows in the file as received and in the JSON
 * delivered. Invented kit data, in the kit's CSV order layout (packages/starter-kit/samples).
 */
export const DISPUTED_ORDER = {
  folder: 'csv-to-json',
  route: 'KIT-CSV-JSON',
  partner: 'KIT-NORTH',
  /** What the clip types into the Documents Partner filter, and the match it picks. */
  partnerSearch: 'Kit North',
  partnerLabel: 'KIT-NORTH · Kit North Buyer',
  file: 'kit-north-reorder.csv',
  ref: 'KN-1003',
  output: 'KN-1003.json',
  text: 'HDR,KN-1003,20261223,Kit North Buyer|Northtown\nLIN,1,KIT-0100,40,12.50\n',
} as const;

export const SHOTS: readonly ShotEntry[] = [
  {
    id: 'trace',
    route: '/t/{tenant}/outbound',
    reach: `Open the trace of ${KIT_ORDER_OUTPUT} from its row.`,
    alt: `The trace of the kit order ${KIT_ORDER_REF}: its lineage from the received CSV file ${KIT_CSV_FILE} to the delivered JSON file ${KIT_ORDER_OUTPUT}.`,
    viewport: VIEWPORT,
    themes: THEMES,
    role: 'admin',
  },
  {
    id: 'visual-mapper',
    route: '/t/{tenant}/config/mappings',
    reach: 'Open the mapping KIT-CSV-TO-JSON and its Visual tab.',
    alt: 'The Visual tab of the mapping studio on the kit mapping from a CSV order to JSON: its steps as nodes on a canvas.',
    viewport: VIEWPORT,
    themes: THEMES,
    role: 'admin',
  },
  {
    id: 'grammar-tree',
    route: '/t/{tenant}/config/grammars',
    reach: 'Open the grammar ZZ_DEMO_ORDER.',
    alt: 'The grammar editor on the kit grammar ZZ_DEMO_ORDER, an invented demo X12 order, with its structure shown as a tree.',
    viewport: VIEWPORT,
    themes: THEMES,
    role: 'admin',
  },
  {
    id: 'outbound',
    route: '/t/{tenant}/outbound',
    alt: 'The Outbound list with the files the kit routes delivered, each with its status and acknowledgement state.',
    viewport: VIEWPORT,
    themes: THEMES,
    role: 'admin',
  },
  {
    id: 'route-form',
    route: '/t/{tenant}/config/routes',
    reach: 'Open the route KIT-CSV-JSON.',
    // WP-1002b: the window ends inside the inbound leg, so the alt names only what it shows.
    alt: 'The form of the kit route KIT-CSV-JSON: its code, name and mode, and the start of its inbound leg with channel, format, message type and fixed sending partner.',
    viewport: VIEWPORT,
    themes: THEMES,
    role: 'admin',
  },
  {
    id: 'documents-search',
    route: '/t/{tenant}/documents',
    reach: `Filter by the business reference ${KIT_ORDER_REF}.`,
    alt: `The Documents list filtered by the business reference ${KIT_ORDER_REF}, showing the kit order with that reference.`,
    viewport: VIEWPORT,
    themes: THEMES,
    role: 'admin',
  },
];

export const CLIPS: readonly ClipEntry[] = [
  {
    id: 'build-route',
    route: '/t/{tenant}/config/routes',
    caption: "A route that turns a partner's CSV orders into JSON.",
    steps: captionSteps('build-route'),
    viewport: VIEWPORT,
    theme: 'light',
    role: 'admin',
  },
  {
    id: 'edit-mapping',
    route: '/t/{tenant}/config/mappings',
    caption: 'One mapping, read as code and as a graph.',
    steps: captionSteps('edit-mapping'),
    viewport: VIEWPORT,
    theme: 'light',
    role: 'admin',
  },
  {
    id: 'track-document',
    route: '/t/{tenant}/documents',
    caption: "Checking a partner's order against the file they sent.",
    steps: captionSteps('track-document'),
    viewport: VIEWPORT,
    theme: 'light',
    role: 'admin',
  },
];

/**
 * WP-1006: the steps capture.spec.ts scripts for each clip, in order. Each has a caption line
 * (checks.ts captionProblems), so no step happens without a caption saying what it does.
 */
export const SCRIPTED_STEPS: Readonly<Record<string, readonly string[]>> = {
  'build-route': ['open-form', 'code-name', 'inbound-leg', 'outbound-leg', 'review', 'save'],
  'edit-mapping': ['open-list', 'open-mapping', 'visual-tab', 'canvas', 'keyboard', 'wrap-up'],
  'track-document': ['partner-calls', 'search-partner', 'open-trace', 'input', 'output', 'wrap-up'],
};

/** The capture tenant's display name; its slug gets a random suffix so each run starts fresh. */
export const TENANT_NAME = 'Kit Tour Company';
export const TENANT_SLUG_PREFIX = 'kit-tour';

/** The person signed in for the capture: an invented name at an RFC 2606 domain. */
export const KIT_ADMIN = {
  sub: '00000000-0000-4000-8000-0000000c0001',
  email: 'kit.admin@example.com',
  name: 'Kit Admin',
} as const;

/** The file a shot or clip writes, relative to the landing assets folder. */
export const shotFile = (id: string, theme: Theme) => `shots/${id}-${theme}.png`;
export const clipFile = (id: string) => `clips/${id}.webm`;
export const posterFile = (id: string) => `clips/${id}-poster.png`;

/** A route with the capture tenant's slug. */
export const routeFor = (route: string, slug: string) => route.replace('{tenant}', slug);
