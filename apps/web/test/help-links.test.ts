import { ERROR_CODES } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import site from '../src/generated/docs-site.json' with { type: 'json' };
import { FORM_SCHEMAS } from '../src/lib/generated-forms';
import {
  channelHelp,
  EXTRA_HELP,
  envelopeHelp,
  errorHelp,
  type HelpTarget,
  helpHref,
  missingHelpTargets,
  PARTNER_HELP,
  parseDocsIndex,
  SCREEN_HELP,
  screenHelp,
} from '../src/lib/help-links';
import { SCREENS } from '../src/lib/nav';

// WP-910 AC1: every help link the console can show points at a page and anchor of the guide the
// console serves under /docs. The index is the built site's own index.json, as codegen copied it
// into the console (scripts/emit-docs-site.ts), so this checks what is served.
const index = parseDocsIndex(JSON.parse(site.files['index.json'] ?? 'null'));

/** Every target the console can link, from the map and the generated forms and catalogue. */
function everyTarget(): HelpTarget[] {
  return [
    ...Object.values(SCREEN_HELP),
    ...Object.values(EXTRA_HELP),
    PARTNER_HELP,
    ...FORM_SCHEMAS.channels.map((c) => channelHelp(c.type, c.direction)),
    channelHelp('no-such-adapter', 'IN', false),
    ...Object.keys(FORM_SCHEMAS.envelope).map((e) => envelopeHelp(e)),
    ...ERROR_CODES.map((code) => errorHelp(code)),
    errorHelp('TENANT_OWN_CODE'),
  ];
}

describe('WP-910 AC1 the help link map against the built guide index', () => {
  it('WP-910 AC1 the served guide carries an index with pages and anchors', () => {
    expect(index.pages.length).toBeGreaterThan(10);
    expect(index.pages.find((p) => p.path === 'index.html')).toBeDefined();
  });

  it('WP-910 AC1 every link map target exists as a page and anchor of the built site', () => {
    const targets = everyTarget();
    expect(targets.length).toBeGreaterThan(60);
    expect(missingHelpTargets(targets, index)).toEqual([]);
  });

  it('WP-910 AC1 a deliberately wrong anchor or page fails the check', () => {
    const wrong: HelpTarget[] = [
      { page: 'channels/index.html', anchor: 'no-such-heading', label: 'Channels' },
      { page: 'no-such-page.html', label: 'Nothing' },
      { page: 'channels/index.html', label: 'Channels' },
    ];
    expect(missingHelpTargets(wrong, index)).toEqual([
      'channels/index.html#no-such-heading (Channels)',
      'no-such-page.html (Nothing)',
    ]);
  });

  it('WP-910 AC1 an index that is not the guide index is refused', () => {
    expect(() => parseDocsIndex({ pages: [{ path: 1 }] })).toThrow();
  });

  it('WP-910 AC2 every section 14 screen has a guide page in the map', () => {
    for (const screen of SCREENS) {
      expect(SCREEN_HELP[screen.path], screen.title).toBeDefined();
    }
  });

  it('WP-910 AC3 REQ-WEB-009 channel links follow type and direction to the reference anchor', () => {
    expect(helpHref(channelHelp('sftp', 'IN'))).toBe('/docs/reference/channels/sftp.html#sftp-in');
    expect(helpHref(channelHelp('s3', 'OUT'))).toBe('/docs/reference/channels/s3.html#s3-out');
    expect(helpHref(channelHelp('http-out', 'OUT'))).toBe(
      '/docs/reference/channels/http-out.html#http-out-out',
    );
    // A stored type no registered adapter knows has no reference page of its own.
    expect(helpHref(channelHelp('legacy', 'IN', false))).toBe(
      '/docs/reference/index.html#channel-settings',
    );
  });

  it('WP-910 AC3 REQ-ENG-007 error links go to the code entry; unknown codes to the list', () => {
    expect(helpHref(errorHelp('PARSE_SYNTAX'))).toBe('/docs/reference/errors.html#PARSE_SYNTAX');
    expect(helpHref(errorHelp('ORDER_REJECTED'))).toBe('/docs/reference/errors.html#error-codes');
    expect(helpHref(envelopeHelp('EDIFACT'))).toBe('/docs/reference/envelopes.html#edifact');
  });

  it('WP-910 AC2 screen help follows item, reference and sub paths to their screen', () => {
    expect(screenHelp([])).toBe(SCREEN_HELP['']);
    expect(screenHelp(['config', 'channels'])).toBe(SCREEN_HELP['config/channels']);
    expect(screenHelp(['config', 'channels', 'c1'])).toBe(SCREEN_HELP['config/channels']);
    expect(screenHelp(['config', 'grammars', 'g1', 'reference'])).toBe(
      SCREEN_HELP['config/grammars'],
    );
    expect(screenHelp(['trace', 'a1'])).toBe(SCREEN_HELP.trace);
    expect(screenHelp(['nowhere'])).toBeUndefined();
  });
});
