import { describe, expect, it } from 'vitest';
import { SCREENS, screenForPath, visibleScreens } from '../src/lib/nav';

// Section 14 screens table, by minimum role, written out independently of src/lib/nav.ts.
// Config screens open for every role, read-only below Developer (Q-151, Q-147).
const CONFIG = [
  'Partners',
  'Channels',
  'Routes',
  'Translations',
  'Grammars',
  'Mapping studio',
  'Code lists',
];
// Q-225: Counters and state is a Viewer screen (section 14, amended 2026-12-22).
const VIEWER = [
  'Dashboard',
  'Inbound',
  'Documents',
  'Outbound',
  'Trace',
  'Runs',
  ...CONFIG,
  'Counters and state',
];
const OPERATOR = [...VIEWER, 'Errors'];
const DEVELOPER = [...OPERATOR];
// CR-042: Alert rules is an Admin screen; WP-814 (CR-092) adds Webhooks, WP-810 Sign-in.
const ADMIN = [
  ...DEVELOPER,
  'Users',
  'API keys',
  'Config bundles',
  'Audit log',
  'Alert rules',
  'Webhooks',
  'Sign-in',
];

const titles = (role: Parameters<typeof visibleScreens>[0]) =>
  visibleScreens(role)
    .map((s) => s.title)
    .sort();

describe('REQ-WEB-004 navigation by role', () => {
  it('REQ-WEB-004 viewer sees exactly the Viewer screens', () => {
    expect(titles('VIEWER')).toEqual([...VIEWER].sort());
  });
  it('REQ-WEB-004 operator sees Viewer screens and Errors', () => {
    expect(titles('OPERATOR')).toEqual([...OPERATOR].sort());
  });
  it('REQ-WEB-004 developer sees the Operator screens', () => {
    expect(titles('DEVELOPER')).toEqual([...DEVELOPER].sort());
  });
  it('REQ-WEB-004 admin sees every section 14 screen', () => {
    expect(titles('ADMIN')).toEqual([...ADMIN].sort());
    expect(SCREENS).toHaveLength(ADMIN.length);
  });
  it('REQ-WEB-004 navigation is grouped as Monitoring, Config and Admin', () => {
    expect(new Set(SCREENS.map((s) => s.group))).toEqual(
      new Set(['Monitoring', 'Config', 'Admin']),
    );
    expect(SCREENS.filter((s) => s.group === 'Admin').every((s) => s.minRole === 'ADMIN')).toBe(
      true,
    );
  });
});

describe('WP-520 AC1 config screens for every role', () => {
  for (const role of ['VIEWER', 'OPERATOR', 'DEVELOPER', 'ADMIN'] as const) {
    it(`REQ-WEB-004 Q-151 ${role.toLowerCase()} sees every config screen in navigation`, () => {
      for (const title of CONFIG) expect(titles(role)).toContain(title);
    });
  }
  it('REQ-WEB-004 Q-225 counters and state shows for every role', () => {
    for (const role of ['VIEWER', 'OPERATOR', 'DEVELOPER', 'ADMIN'] as const) {
      expect(titles(role)).toContain('Counters and state');
    }
    expect(SCREENS.find((s) => s.title === 'Counters and state')?.minRole).toBe('VIEWER');
  });
  it('REQ-WEB-004 Q-151 admin screens show for admin only', () => {
    const admin = ['Users', 'API keys', 'Config bundles', 'Audit log'];
    for (const role of ['VIEWER', 'OPERATOR', 'DEVELOPER'] as const) {
      for (const title of admin) expect(titles(role)).not.toContain(title);
    }
    for (const title of admin) expect(titles('ADMIN')).toContain(title);
  });
});

describe('WP-520 AC2 per-item config paths map to their screens', () => {
  it('REQ-WEB-003 Q-140 config/<screen>/<id> maps to its config screen', () => {
    expect(screenForPath(['config', 'partners', 'p1'])?.title).toBe('Partners');
    expect(screenForPath(['config', 'channels', 'c1'])?.title).toBe('Channels');
    expect(screenForPath(['config', 'routes', 'r1'])?.title).toBe('Routes');
    expect(screenForPath(['config', 'translations', 't1'])?.title).toBe('Translations');
    expect(screenForPath(['config', 'code-lists', 'l1'])?.title).toBe('Code lists');
    expect(screenForPath(['config', 'grammars', 'g1'])?.title).toBe('Grammars');
    expect(screenForPath(['config', 'mappings', 'm1'])?.title).toBe('Mapping studio');
  });
  it('REQ-WEB-003 Q-140 counters item paths and deeper paths are rejected', () => {
    expect(screenForPath(['config', 'counters', 'x'])).toBeUndefined();
    expect(screenForPath(['config', 'partners', 'p1', 'edit'])).toBeUndefined();
    expect(screenForPath(['config', 'mappings', 'm1', 'v2'])).toBeUndefined();
    expect(screenForPath(['config', 'nope', 'x'])).toBeUndefined();
    expect(screenForPath(['admin', 'users', 'u1'])).toBeUndefined();
  });
});

describe('REQ-WEB-003 screen paths under /t/[tenant]', () => {
  it('REQ-WEB-003 maps section 14 paths, including id paths, to screens', () => {
    expect(screenForPath([])?.title).toBe('Dashboard');
    expect(screenForPath(['config', 'partners'])?.title).toBe('Partners');
    expect(screenForPath(['trace', 'a1b2'])?.title).toBe('Trace');
    expect(screenForPath(['config', 'mappings', 'm1'])?.title).toBe('Mapping studio');
    expect(screenForPath(['admin', 'api-keys'])?.title).toBe('API keys');
    expect(screenForPath(['nope'])).toBeUndefined();
    expect(screenForPath(['trace', 'a', 'b'])).toBeUndefined();
  });
});
