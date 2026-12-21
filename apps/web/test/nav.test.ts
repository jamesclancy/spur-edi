import { describe, expect, it } from 'vitest';
import { SCREENS, screenForPath, visibleScreens } from '../src/lib/nav';

// Section 14 screens table, by minimum role, written out independently of src/lib/nav.ts.
const VIEWER = ['Dashboard', 'Inbound', 'Documents', 'Outbound', 'Trace', 'Runs'];
const OPERATOR = [...VIEWER, 'Errors'];
const DEVELOPER = [
  ...OPERATOR,
  'Partners',
  'Channels',
  'Routes',
  'Translations',
  'Grammars',
  'Mapping studio',
  'Code lists',
  'Counters and state',
];
const ADMIN = [...DEVELOPER, 'Users', 'API keys', 'Config bundles', 'Audit log'];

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
  it('REQ-WEB-004 developer also sees every Config screen', () => {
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
