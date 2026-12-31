// WP-912: the access management and sign-in pages of the user guide. The role table must equal
// the role rules the console uses (and the section 15 matrix), so a changed permission fails here;
// the numbers the pages state (invitation lifetime and daily limit, rate limits, domain cap) and
// the names they show (TXT record, scoped screens, the MFA page) are read from the code.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RATE_LIMIT_DEFAULTS } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { buildSite } from '../src/site.ts';
import {
  atLeast,
  IDENTITY_PROVIDERS_SOURCE,
  INVITATIONS_SOURCE,
  lowestOf,
  MFA_PAGE_SOURCE,
  ROLE_COLUMNS,
  type Role,
  readCapabilities,
  readMcpPayloadMinRole,
  readNumber,
  readRoleGates,
  readRoleOrder,
  readScopedScreenPaths,
  readScreens,
  readSyncMinRoles,
  readTemplatePrefix,
  repoFile,
  SECTION_15,
  tableUnder,
  withoutNote,
} from './access-sources.ts';
import { plainText, section, tableColumn } from './guide-sources.ts';

const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const access = readFileSync(join(guideDir, 'admin/access.md'), 'utf8');
const signIn = readFileSync(join(guideDir, 'admin/sign-in.md'), 'utf8');

const ROLE_TABLE_HEADING = 'What each role may do';
const ROLE_HEADER = ['Capability', 'Admin', 'Developer', 'Operator', 'Viewer'];

/**
 * The console rule behind each row of the matrix: the lowest role of every capability, screen or
 * gate the row covers. They must agree with each other, and the guide's Yes and No follow from it.
 */
function consoleRules(): Map<string, Role[]> {
  const caps = readCapabilities();
  const cap = (name: string): Role => {
    const role = caps.get(name);
    if (role === undefined) throw new Error(`no console capability ${name}`);
    return role;
  };
  const screen = (path: string): Role => {
    const found = readScreens().find((s) => s.path === path);
    if (found === undefined) throw new Error(`no console screen ${path}`);
    return found.minRole;
  };
  const gates = (path: string): Role[] => {
    const names = readRoleGates(path);
    if (names.length === 0) throw new Error(`${path}: no RoleGate`);
    return names.map(cap);
  };
  const admin = 'apps/web/src/components/admin';
  const sync = readSyncMinRoles();
  return new Map([
    ['View dashboards, lists, traces, metadata', [cap('view')]],
    ['Download payloads, view trees', [cap('downloadPayload'), cap('viewTree')]],
    [
      'Retry, reprocess, resend, discard, run route',
      ['retry', 'reprocess', 'resend', 'discard', 'runRoute'].map(cap),
    ],
    ['Edit partners, channels, routes, rules', [cap('editConfig')]],
    [
      'Edit grammars, mappings, code lists; publish',
      ['editGrammar', 'editMapping', 'editCodeList', 'publish'].map(cap),
    ],
    ['Set channel secrets', [cap('setChannelSecret')]],
    ['Reset counters', [cap('resetCounter')]],
    [
      'Users, roles, API keys',
      [cap('manageUsers'), cap('manageApiKeys'), screen('admin/users'), screen('admin/api-keys')],
    ],
    ['Apply config bundles', [cap('applyBundle'), screen('admin/bundles')]],
    [
      'Archive and restore config items',
      gates('apps/web/src/components/config/archive-controls.tsx'),
    ],
    [
      'Invitations, member removal, membership scopes, tenant sign-in settings',
      [
        ...gates(`${admin}/users-screen.tsx`),
        ...gates(`${admin}/sign-in-screen.tsx`),
        ...gates(`${admin}/tenant-mfa-setting.tsx`),
        screen('admin/users'),
        screen('admin/sign-in'),
      ],
    ],
    ['Webhook subscriptions and signing secrets', [screen('admin/webhooks')]],
    ['Turn on MCP payload access for the tenant', gates(`${admin}/tenant-mcp-payload-setting.tsx`)],
    [
      'Read payloads through the MCP server, when the tenant turned it on',
      [readMcpPayloadMinRole()],
    ],
    ['Synchronous validate', [sync.validate]],
    ['Synchronous translate', [sync.translate]],
  ]);
}

/** Console capabilities the matrix has no row for, each with the phrase the page uses for it. */
const CAPABILITIES_IN_PROSE: Record<string, string> = {
  overridePublish: 'publish a mapping while its test cases fail',
};

const yesNo = (allowed: boolean) => (allowed ? 'Yes' : 'No');

describe('WP-912 AC1 the role table', () => {
  const guide = tableUnder(access, ROLE_TABLE_HEADING);
  const spec = tableUnder(repoFile(SECTION_15), 'Role matrix');

  it('WP-912 AC1 section 15 the guide table has the matrix rows, P8 rows included, with its answers', () => {
    expect(guide.header).toEqual(ROLE_HEADER);
    expect(spec.header).toEqual(ROLE_HEADER);
    const specRows = spec.rows.map(([label, ...cells]) => [withoutNote(label as string), ...cells]);
    expect(guide.rows).toEqual(specRows);
    expect(guide.rows.length).toBeGreaterThanOrEqual(16);
  });

  it('WP-912 AC1 REQ-WEB-004 each row equals the role rules the console uses', () => {
    const rules = consoleRules();
    expect(guide.rows.map((r) => r[0])).toEqual([...rules.keys()]);
    const order = readRoleOrder();
    expect([...order].reverse()).toEqual([...ROLE_COLUMNS]);
    for (const [label, ...cells] of guide.rows) {
      const mins = rules.get(label as string) ?? [];
      // Every capability, screen and gate behind one row must ask for the same role.
      expect(new Set(mins).size, `${label}: ${mins.join(', ')}`).toBe(1);
      const min = lowestOf(mins, order);
      const expected = ROLE_COLUMNS.map((role) => yesNo(atLeast(role, min, order)));
      expect(cells, label).toEqual(expected);
    }
  });

  it('WP-912 AC1 every console capability is in the table or named on the page', () => {
    const covered = new Set([
      'view',
      'downloadPayload',
      'viewTree',
      'retry',
      'reprocess',
      'resend',
      'discard',
      'runRoute',
      'editConfig',
      'editGrammar',
      'editMapping',
      'editCodeList',
      'publish',
      'setChannelSecret',
      'resetCounter',
      'manageUsers',
      'manageApiKeys',
      'applyBundle',
    ]);
    const caps = readCapabilities();
    const text = plainText(section(access, 'Roles'));
    for (const [name, role] of caps) {
      if (covered.has(name)) continue;
      const phrase = CAPABILITIES_IN_PROSE[name];
      expect(phrase, `capability ${name} has no row and no phrase`).toBeDefined();
      expect(text).toContain(phrase);
      expect(role).toBe('ADMIN');
      expect(text).toMatch(/Only an Admin can publish a mapping while its test cases fail/);
    }
    expect(caps.size).toBe(covered.size + Object.keys(CAPABILITIES_IN_PROSE).length);
  });

  it('WP-912 AC1 REQ-SEC-015 the scoped screens are the console list, in navigation order', () => {
    const scoped = new Set(readScopedScreenPaths());
    const titles = readScreens()
      .filter((s) => scoped.has(s.path))
      .map((s) => s.title);
    expect(titles.length).toBe(scoped.size);
    const listed = tableColumn(section(access, 'What a scoped member sees'), 0);
    expect(listed).toEqual(titles);
  });
});

describe('WP-912 access management page', () => {
  it('WP-912 deliverable 1 REQ-SEC-014 invitations: lifetime, single use, one answer, daily limit, revoke', () => {
    const days = readNumber(INVITATIONS_SOURCE, 'INVITATION_TTL_MS') / (24 * 60 * 60 * 1000);
    const perDay = readNumber(INVITATIONS_SOURCE, 'INVITATION_EMAILS_PER_DAY');
    expect(days).toBe(7);
    const text = plainText(section(access, 'Invite people by email'));
    for (const phrase of [
      `${days} days`,
      'works once',
      'verified email',
      'without regard to case',
      `${perDay} invitation emails`,
      'UTC day',
      'Pending invitations',
      'Resend',
      'Revoke',
      'the same answer',
      'This invitation cannot be used',
      'joins at once',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('WP-912 deliverable 1 changing a role is confirmed, audited and applies on the next request', () => {
    const text = plainText(section(access, 'Change a role'));
    for (const phrase of ['Change role', 'audited', 'next request', 'last Admin']) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('WP-912 deliverable 1 REQ-API-013 removal keeps the last admin and revokes keys for good', () => {
    const text = plainText(section(access, 'Remove a member'));
    for (const phrase of [
      'last Admin',
      'next request',
      'revoked at once',
      'never come back',
      'audited',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('WP-912 deliverable 1 REQ-SEC-015 scoped memberships: Operator or Viewer only, and what is hidden', () => {
    const text = plainText(section(access, 'Partner-scoped memberships'));
    for (const phrase of ['Operator', 'Viewer', 'partner groups', 'Admin or Developer']) {
      expect(text, phrase).toContain(phrase);
    }
    const hidden = plainText(section(access, 'What a scoped member does not see'));
    for (const phrase of [
      'channels',
      'routes',
      'translation rules',
      'grammars',
      'mappings',
      'code lists',
      'counters',
      'audit log',
      'Runs',
      'no known partner',
      'NOT_FOUND',
    ]) {
      expect(hidden, phrase).toContain(phrase);
    }
  });

  it('WP-912 deliverable 1 REQ-SEC-005 API keys: shown once, scoped, revocable, last use recorded', () => {
    const text = plainText(section(access, 'API keys'));
    for (const phrase of [
      'shown once',
      'scopes',
      'lower',
      'Revoke',
      'cannot be restored',
      'Last used',
      'x-api-key',
      'Authorization: Bearer',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('WP-912 deliverable 1 REQ-API-014 rate limits: the defaults and the RATE_LIMITED answer', () => {
    const text = plainText(section(access, 'Rate limits'));
    for (const phrase of [
      `${RATE_LIMIT_DEFAULTS.graphqlPerMinute} GraphQL requests`,
      `${RATE_LIMIT_DEFAULTS.syncPerMinute} calls`,
      'RATE_LIMITED',
      'retryAfterSeconds',
      'Retry-After',
      '429',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });
});

describe('WP-912 sign-in page', () => {
  it('WP-912 deliverable 2 REQ-SEC-016 the provider, the TXT record and what its users reach', () => {
    const name = readTemplatePrefix(IDENTITY_PROVIDERS_SOURCE, 'txtRecordName');
    const value = readTemplatePrefix(IDENTITY_PROVIDERS_SOURCE, 'txtRecordValue');
    const domains = readNumber(IDENTITY_PROVIDERS_SOURCE, 'MAX_EMAIL_DOMAINS');
    const text = plainText(section(signIn, 'Your own identity provider'));
    for (const phrase of [
      'SAML',
      'OIDC',
      'Metadata URL',
      'Issuer URL',
      'Client secret',
      'https',
      name,
      value,
      `${domains} domains`,
      'another tenant',
      'Turn on',
      'this tenant only',
      'audited',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('WP-912 deliverable 2 REQ-SEC-002 the MFA policy and what a user without MFA sees', () => {
    const page = /<h1[^>]*>([^<]+)<\/h1>/.exec(repoFile(MFA_PAGE_SOURCE))?.[1];
    expect(page).toBe('Multi-factor sign-in required');
    const text = plainText(section(signIn, 'Require multi-factor sign-in'));
    for (const phrase of [
      page as string,
      'MFA_REQUIRED',
      'FORBIDDEN',
      'API keys are not affected',
      'yourself',
      'audited',
      'identity provider',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });
});

describe('WP-912 AC3 AC4 AC5 examples, enforcement and links', () => {
  const both = `${access}\n${signIn}`;

  it('WP-912 AC3 every email and host is an example.com name', () => {
    const emails = [...both.matchAll(/[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g)].map((m) => m[1]);
    expect(emails.length).toBeGreaterThan(0);
    for (const domain of emails) expect(domain).toMatch(/(^|\.)example\.com$/);
    const hosts = [...both.matchAll(/https:\/\/([^/\s)`]+)/g)].map((m) => m[1]);
    for (const host of hosts) expect(host).toMatch(/(^|\.)example\.com$/);
    const domains = [...both.matchAll(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|co\.uk)\b/g)].map(
      (m) => m[0],
    );
    for (const domain of domains) expect(domain).toMatch(/(^|\.)example\.com$/);
  });

  it('WP-912 AC3 TXT values, keys and tokens are visibly fake', () => {
    const value = readTemplatePrefix(IDENTITY_PROVIDERS_SOURCE, 'txtRecordValue');
    const secrets = [
      ...[...both.matchAll(new RegExp(`${value}([\\w-]+)`, 'g'))].map((m) => m[1]),
      ...[...both.matchAll(/\bspur_([\w-]+)/g)].map((m) => m[1]),
      ...[...both.matchAll(/\/invite\/([\w-]+)/g)].map((m) => m[1]),
    ];
    expect(secrets.length).toBeGreaterThanOrEqual(3);
    for (const secret of secrets) expect(secret).toMatch(/EXAMPLE/);
  });

  it('WP-912 the published pages name no work package, question or change request id', () => {
    expect(both).not.toMatch(/\b(?:WP|Q|CR|REQ)-\d/);
    expect(both).not.toMatch(/This page is planned/);
  });

  it('WP-912 AC4 REQ-WEB-004 both pages say the API enforces every check', () => {
    for (const page of [access, signIn]) {
      const text = plainText(section(page, 'The API enforces every check'));
      expect(text).toMatch(/The API checks every request/);
      expect(text).toMatch(/only a convenience/);
    }
  });

  it('WP-912 AC5 the guide builds with both pages and no broken link', () => {
    const site = buildSite(guideDir);
    expect(site.problems).toEqual([]);
    for (const page of ['admin/access.md', 'admin/sign-in.md']) {
      const entry = site.index.pages.find((p) => p.source === page);
      expect(entry?.title).toBeDefined();
      expect(site.files.get(entry?.path ?? '')).not.toContain('This page is planned');
    }
  });
});
