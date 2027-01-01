// WP-911 deliverable 1: the starter kit page checked against the kit itself. The page had no
// test of its own; these tie its tables, counts, folders, build output and rule scores to
// packages/starter-kit and the engine's rule scoring.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scoreOf } from '../../../packages/engine/src/rules/score.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const KIT = join(REPO, 'packages/starter-kit');
const page = readFileSync(join(REPO, 'docs/guide/starter-kit.md'), 'utf8');

interface Coded {
  code: string;
}
const kit = <T extends Coded>(file: string): T[] =>
  JSON.parse(readFileSync(join(KIT, 'kit', `${file}.json`), 'utf8')) as T[];
const codes = (file: string) => kit(file).map((e) => e.code);
const ticked = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
/** The text under a `##` or `###` heading, up to the next heading of any level. */
const section = (text: string, heading: string) =>
  text.split(new RegExp(`^#{2,3} ${heading}$`, 'm'))[1]?.split(/^#{1,6} /m)[0] ?? '';
/** The body rows of every table in text, cells trimmed, backticks kept. */
const tableRows = (text: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('|') && !/^\|[\s|-]+\|$/.test(line))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim()),
    )
    .filter((cells) => !['Item', 'Route'].includes(cells[0] ?? ''));
const NUMBER_WORDS: Record<string, number> = { Six: 6, Twelve: 12, three: 3, six: 6 };

const inside = tableRows(section(page, 'What is inside').split('The routes:')[0] ?? '');
const row = (item: string) => inside.find((r) => r[0] === item) ?? [];

describe('WP-911 AC2 the starter kit page equals the kit', () => {
  it('WP-911 AC2 the partners, group, profile, mappings and code list are the kit codes', () => {
    expect(ticked(row('Partners')[1] ?? '').sort()).toEqual(codes('partners').sort());
    expect(ticked(row('Partner group')[1] ?? '')[0]).toBe(codes('partner-groups')[0]);
    expect(ticked(row('Envelope profile')[1] ?? '')).toEqual(codes('envelope-profiles'));
    expect(ticked(row('Mappings')[1] ?? '').sort()).toEqual(codes('mappings').sort());
    expect(ticked(row('Code list')[1] ?? '')).toEqual(codes('code-lists'));
  });

  it('WP-911 AC2 the counts of partners, channels, rules and routes are the kit counts', () => {
    const count = (text: string, noun: string) =>
      NUMBER_WORDS[new RegExp(`\\b(\\w+)(?: invented)? ${noun}`).exec(text)?.[1] ?? ''];
    expect(count(page, 'partners')).toBe(codes('partners').length);
    expect(count(page, 'routes')).toBe(codes('routes').length);
    expect(NUMBER_WORDS[/^(\w+)/.exec(row('Channels')[1] ?? '')?.[1] ?? '']).toBe(
      codes('channels').length,
    );
    expect(NUMBER_WORDS[/^(\w+):/.exec(row('Translation rules')[1] ?? '')?.[1] ?? '']).toBe(
      codes('rules').length,
    );
    const formats = kit<Coded & { fromMessageType: string; fromEditype: string }>('rules')
      .filter((r) => r.fromMessageType === 'kit_order_v1')
      .map((r) => r.fromEditype);
    expect(new Set(formats)).toEqual(new Set(['csv', 'fixed', 'json']));
  });

  it('WP-911 AC2 each route row names the kit route, its inbound folder, samples and results', () => {
    const routes = kit<Coded & { inbound: { channel: string }[] }>('routes');
    const channels = kit<Coded & { settings?: { folder?: string } }>('channels');
    const rows = tableRows(section(page, 'What is inside').split('The routes:')[1] ?? '');
    expect(rows.map((r) => ticked(r[0] ?? '')[0]).sort()).toEqual(routes.map((r) => r.code).sort());
    for (const [routeCell = '', folderCell = '', samples = '', results = ''] of rows) {
      const route = routes.find((r) => r.code === ticked(routeCell)[0]);
      const folder = ticked(folderCell)[0] ?? '';
      const inbound = channels.find((c) => c.code === route?.inbound[0]?.channel);
      expect(inbound?.settings?.folder, routeCell).toBe(`/tmp/spur-starter-kit/${folder}`);
      const dir = folder.replace(/\/in$/, '');
      for (const name of ticked(samples).filter((n) => /\.\w+$/.test(n))) {
        expect(existsSync(join(KIT, 'samples', dir, name)), `${dir}/${name}`).toBe(true);
      }
      for (const name of ticked(results).filter((n) => /\.\w+$/.test(n))) {
        expect(existsSync(join(KIT, 'expected', dir, name)), `${dir}/${name}`).toBe(true);
      }
    }
  });

  it('WP-911 AC2 the folder root and the build output are the kit constants', () => {
    const kitSource = readFileSync(join(KIT, 'src/kit.ts'), 'utf8');
    const root = /DEFAULT_FOLDER_ROOT = '([^']+)'/.exec(kitSource)?.[1];
    expect(root).toBe('/tmp/spur-starter-kit');
    expect(page).toContain(`\`${root}/\``);
    const name = /KIT_NAME = '([^']+)'/.exec(readFileSync(join(KIT, 'src/build.ts'), 'utf8'))?.[1];
    expect(page).toContain(`packages/starter-kit/dist/${name}.zip`);
  });

  it('WP-911 AC2 REQ-PRT-010 the rule scores the page states are the engine scores', () => {
    const none = { fromPartner: false, toPartner: false, fromGroup: false, toGroup: false };
    const text = section(page, 'Rule specificity');
    expect(text).toContain(`sending partner scores ${scoreOf({ ...none, fromPartner: true })}`);
    expect(text).toContain(`sending group scores ${scoreOf({ ...none, fromGroup: true })}`);
    expect(text).toContain(`scores ${scoreOf({ ...none, toPartner: true })} and picks`);
  });
});
