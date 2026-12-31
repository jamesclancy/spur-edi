// WP-912: what the access management and sign-in pages are checked against, read from the code
// that enforces or shows each rule (no console or API change): the console's role rules
// (`packages/ui/src/roles.ts`, `apps/web/src/lib/nav.ts`, the role gates of the admin and archive
// components), the MCP payload roles, the sync endpoint roles, and the section 15 matrix. The
// source files are test inputs in tools/docs-site/turbo.json, so a change to them re-runs the tests.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Lexer, type Token, type Tokens } from 'marked';

export const repoFile = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

export const ROLES_SOURCE = 'packages/ui/src/roles.ts';
export const NAV_SOURCE = 'apps/web/src/lib/nav.ts';
export const MCP_PAYLOAD_SOURCE = 'apps/mcp/src/payload-tools.ts';
export const SYNC_SOURCE = 'apps/api/src/sync.ts';
export const SECTION_15 = 'specs/sections/15-security-tenancy-and-access.md';
export const INVITATIONS_SOURCE = 'packages/graphql/src/invitations.ts';
export const IDENTITY_PROVIDERS_SOURCE = 'packages/graphql/src/identity-providers.ts';
export const MFA_PAGE_SOURCE = 'apps/web/src/components/mfa-required.tsx';

/** The role columns of the matrix, highest first, as section 15 and the guide print them. */
export const ROLE_COLUMNS = ['ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER'] as const;
export type Role = (typeof ROLE_COLUMNS)[number];

/** `ROLES` of packages/ui, lowest first. */
export function readRoleOrder(source = repoFile(ROLES_SOURCE)): Role[] {
  const match = /export const ROLES = \[([^\]]*)\] as const;/.exec(source);
  if (match === null) throw new Error(`${ROLES_SOURCE}: no ROLES`);
  return [...(match[1] as string).matchAll(/'(\w+)'/g)].map((m) => m[1] as Role);
}

/** `CAPABILITIES` of packages/ui: each console capability and the lowest role that has it. */
export function readCapabilities(source = repoFile(ROLES_SOURCE)): Map<string, Role> {
  const start = source.indexOf('export const CAPABILITIES = {');
  const end = source.indexOf('} as const', start);
  if (start < 0 || end < 0) throw new Error(`${ROLES_SOURCE}: no CAPABILITIES`);
  const body = source.slice(start, end);
  return new Map(
    [...body.matchAll(/^\s+(\w+): '(VIEWER|OPERATOR|DEVELOPER|ADMIN)',$/gm)].map(
      (m) => [m[1] as string, m[2] as Role] as const,
    ),
  );
}

/** The minimum role of each console screen path (`SCREENS` in apps/web/src/lib/nav.ts). */
export function readScreens(
  source = repoFile(NAV_SOURCE),
): { title: string; path: string; minRole: Role }[] {
  return [...source.matchAll(/\{ title: '([^']+)', path: '([^']*)', minRole: '(\w+)'/g)].map(
    (m) => ({ title: m[1] as string, path: m[2] as string, minRole: m[3] as Role }),
  );
}

/** `SCOPED_SCREEN_PATHS` of apps/web/src/lib/nav.ts: the screens a partner-scoped member opens. */
export function readScopedScreenPaths(source = repoFile(NAV_SOURCE)): string[] {
  const match = /SCOPED_SCREEN_PATHS: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)/.exec(source);
  if (match === null) throw new Error(`${NAV_SOURCE}: no SCOPED_SCREEN_PATHS`);
  return [...(match[1] as string).matchAll(/'([^']*)'/g)].map((m) => m[1] as string);
}

/** Every `RoleGate capability="..."` of a console component, in source order. */
export function readRoleGates(path: string): string[] {
  return [...repoFile(path).matchAll(/<RoleGate capability="(\w+)">/g)].map((m) => m[1] as string);
}

/** The lowest role the MCP server lists the payload tools for (`PAYLOAD_ROLES`). */
export function readMcpPayloadMinRole(source = repoFile(MCP_PAYLOAD_SOURCE)): Role {
  const match = /const PAYLOAD_ROLES: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)/.exec(source);
  if (match === null) throw new Error(`${MCP_PAYLOAD_SOURCE}: no PAYLOAD_ROLES`);
  const roles = [...(match[1] as string).matchAll(/'(\w+)'/g)].map((m) => m[1] as Role);
  return lowestOf(roles);
}

/** The lowest role of each sync endpoint, from `roleRefusal` in apps/api/src/sync.ts. */
export function readSyncMinRoles(source = repoFile(SYNC_SOURCE)): {
  translate: Role;
  validate: Role;
} {
  const match = /const min = endpoint === 'translate' \? ROLE_RANK\.(\w+) : ROLE_RANK\.(\w+);/.exec(
    source,
  );
  if (match === null) throw new Error(`${SYNC_SOURCE}: no role minimum in roleRefusal`);
  return {
    translate: (match[1] as string).toUpperCase() as Role,
    validate: (match[2] as string).toUpperCase() as Role,
  };
}

/** The lowest of several roles, in `ROLES` order. */
export function lowestOf(roles: readonly Role[], order = readRoleOrder()): Role {
  if (roles.length === 0) throw new Error('no roles');
  return roles.reduce((a, b) => (order.indexOf(a) <= order.indexOf(b) ? a : b));
}

/** True when `role` is `min` or above. */
export function atLeast(role: Role, min: Role, order = readRoleOrder()): boolean {
  return order.indexOf(role) >= order.indexOf(min);
}

/** A number constant of a module: `export const NAME = <expression of digits and *>;`. */
export function readNumber(path: string, name: string): number {
  const match = new RegExp(`export const ${name} = ([\\d_ *]+);`).exec(repoFile(path));
  if (match === null) throw new Error(`${path}: no number ${name}`);
  return (match[1] as string)
    .split('*')
    .map((n) => Number(n.trim().replace(/_/g, '')))
    .reduce((a, b) => a * b, 1);
}

/** A string-returning arrow `export const name = (x: string) => \`prefix${x}\`` as its prefix. */
export function readTemplatePrefix(path: string, name: string): string {
  const match = new RegExp(`export const ${name} = \\(\\w+: string\\) => \`([^$\`]*)\\$\\{`).exec(
    repoFile(path),
  );
  if (match === null) throw new Error(`${path}: no template ${name}`);
  return match[1] as string;
}

const cellText = (cell: Tokens.TableCell): string => cell.text.trim();

/** The rows of the first table in `tokens`, as plain cell text, header row left out. */
export function tableRows(tokens: readonly Token[]): string[][] {
  const table = tokens.find((t): t is Tokens.Table => t.type === 'table');
  if (table === undefined) throw new Error('no table');
  return table.rows.map((row) => row.map(cellText));
}

/** The first table of a markdown file under a heading, header and rows, as plain cell text. */
export function tableUnder(
  markdown: string,
  heading: string,
): { header: string[]; rows: string[][] } {
  const tokens = new Lexer().lex(markdown);
  const at = tokens.findIndex(
    (t) => t.type === 'heading' && (t as Tokens.Heading).text === heading,
  );
  if (at < 0) throw new Error(`no heading "${heading}"`);
  const table = tokens.slice(at + 1).find((t): t is Tokens.Table => t.type === 'table');
  if (table === undefined) throw new Error(`no table under "${heading}"`);
  return { header: table.header.map(cellText), rows: table.rows.map((r) => r.map(cellText)) };
}

/** A section 15 row label without its trailing note, such as ` (P8)` or ` (P8, CR-094)`. */
export const withoutNote = (label: string): string => label.replace(/ \(P8[^)]*\)$/, '');
