import { type Role, roleAtLeast } from '@spur/ui';

export type NavGroup = 'Monitoring' | 'Config' | 'Admin';

export interface Screen {
  title: string;
  /** Path under /t/[tenant], without a leading slash; '' is the dashboard. */
  path: string;
  /** Minimum role from the section 14 screens table (REQ-WEB-004). */
  minRole: Role;
  group: NavGroup;
}

// SPEC-Q-090: Trace and Mapping studio paths take an id; their navigation entries open the
// path without it. Trace opens its landing page (WP-843, app/t/[tenant]/trace/page.tsx), the
// Mapping studio its list (app/t/[tenant]/config/mappings/page.tsx).
/** Section 14 screens table: every screen has one navigation entry (two for Users and keys). */
export const SCREENS: readonly Screen[] = [
  { title: 'Dashboard', path: '', minRole: 'VIEWER', group: 'Monitoring' },
  { title: 'Errors', path: 'errors', minRole: 'OPERATOR', group: 'Monitoring' },
  { title: 'Inbound', path: 'inbound', minRole: 'VIEWER', group: 'Monitoring' },
  { title: 'Documents', path: 'documents', minRole: 'VIEWER', group: 'Monitoring' },
  { title: 'Outbound', path: 'outbound', minRole: 'VIEWER', group: 'Monitoring' },
  { title: 'Trace', path: 'trace', minRole: 'VIEWER', group: 'Monitoring' },
  { title: 'Runs', path: 'runs', minRole: 'VIEWER', group: 'Monitoring' },
  { title: 'Partners', path: 'config/partners', minRole: 'VIEWER', group: 'Config' },
  { title: 'Channels', path: 'config/channels', minRole: 'VIEWER', group: 'Config' },
  { title: 'Routes', path: 'config/routes', minRole: 'VIEWER', group: 'Config' },
  { title: 'Translations', path: 'config/translations', minRole: 'VIEWER', group: 'Config' },
  { title: 'Grammars', path: 'config/grammars', minRole: 'VIEWER', group: 'Config' },
  { title: 'Mapping studio', path: 'config/mappings', minRole: 'VIEWER', group: 'Config' },
  { title: 'Code lists', path: 'config/code-lists', minRole: 'VIEWER', group: 'Config' },
  // Q-225: every role reads counters; the reset stays Admin only (section 14, amended).
  { title: 'Counters and state', path: 'config/counters', minRole: 'VIEWER', group: 'Config' },
  { title: 'Users', path: 'admin/users', minRole: 'ADMIN', group: 'Admin' },
  { title: 'API keys', path: 'admin/api-keys', minRole: 'ADMIN', group: 'Admin' },
  { title: 'Config bundles', path: 'admin/bundles', minRole: 'ADMIN', group: 'Admin' },
  { title: 'Audit log', path: 'admin/audit', minRole: 'ADMIN', group: 'Admin' },
  // CR-042: section 16 tenant alert rules; admins set them.
  { title: 'Alert rules', path: 'admin/alert-rules', minRole: 'ADMIN', group: 'Admin' },
];

/** Screens whose minimum role is at or below `role` (REQ-WEB-004). */
export function visibleScreens(role: Role): Screen[] {
  return SCREENS.filter((s) => roleAtLeast(role, s.minRole));
}

/**
 * Config screens whose items have their own path, `config/<screen>/<id>` (section 14, Q-140).
 * Counters and state has none.
 */
const CONFIG_ITEM_SCREENS: ReadonlySet<string> = new Set([
  'config/partners',
  'config/channels',
  'config/routes',
  'config/translations',
  'config/code-lists',
  'config/grammars',
  'config/mappings',
]);

/** The screen for a path under /t/[tenant]; Trace and config item id paths match too. */
export function screenForPath(segments: readonly string[]): Screen | undefined {
  const path = segments.join('/');
  const exact = SCREENS.find((s) => s.path === path);
  if (exact) return exact;
  if (segments.length === 2 && segments[0] === 'trace')
    return SCREENS.find((s) => s.path === 'trace');
  if (segments.length === 3 && segments[0] === 'config') {
    const screen = `config/${segments[1]}`;
    if (CONFIG_ITEM_SCREENS.has(screen)) return SCREENS.find((s) => s.path === screen);
  }
  return undefined;
}
