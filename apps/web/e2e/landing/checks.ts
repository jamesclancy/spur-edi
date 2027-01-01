// WP-1002 pure checks of the capture, run before the stack starts and unit tested
// (test/landing-shots.test.ts): the shot and clip lists are well formed and within the budget
// (deliverables 2 and 3, Q-1162), and everything the capture shows is invented data (AC3,
// ADR-012, Q-1095): no host outside RFC 2606, no partner outside the kit, no secret value and no
// ASC X12 transaction set other than the kit's invented one.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LANDING_BUDGET } from '../../../../tools/docs-site/src/landing/budget.ts';
import type { Narration } from '../../../../tools/docs-site/src/landing/narration.ts';
import { type ClipEntry, type ShotEntry, THEMES, VIEWPORT, type Viewport } from './shot-list.ts';

const ID = /^[a-z0-9][a-z0-9-]*$/;
const PLANNING_ID = /\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/;
/** Screens that show secret fields or settings: never photographed. */
const SECRET_SCREENS = [
  '/admin/api-keys',
  '/admin/webhooks',
  '/admin/sign-in',
  '/admin/users',
  '/config/channels',
];

const sameViewport = (a: Viewport, b: Viewport) => a.width === b.width && a.height === b.height;

/** Problems with the shot and clip lists; empty when the capture may start. */
export function listProblems(shots: readonly ShotEntry[], clips: readonly ClipEntry[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const entry = (kind: string, id: string) => `${kind} ${id}`;
  const text = (where: string, value: string, what: string) => {
    if (value.trim() === '') problems.push(`${where}: no ${what}`);
    if (PLANNING_ID.test(value)) problems.push(`${where}: ${what} names a planning id`);
  };
  const common = (kind: string, e: { id: string; route: string }) => {
    const where = entry(kind, e.id);
    if (!ID.test(e.id))
      problems.push(`${where}: the id is not lower case letters, digits, hyphens`);
    if (ids.has(e.id)) problems.push(`${where}: the id is used twice`);
    ids.add(e.id);
    if (!e.route.startsWith('/t/{tenant}/')) {
      problems.push(`${where}: the route ${e.route} is not a console route under /t/{tenant}/`);
    }
    if (SECRET_SCREENS.some((screen) => e.route.includes(screen))) {
      problems.push(`${where}: the route ${e.route} shows secret fields`);
    }
  };
  for (const shot of shots) {
    const where = entry('shot', shot.id);
    common('shot', shot);
    text(where, shot.alt, 'alt text');
    if (!sameViewport(shot.viewport, VIEWPORT)) {
      problems.push(`${where}: the viewport is not ${VIEWPORT.width} by ${VIEWPORT.height}`);
    }
    if (shot.themes.length !== THEMES.length || !THEMES.every((t) => shot.themes.includes(t))) {
      problems.push(`${where}: a shot is taken in both themes, light and dark`);
    }
  }
  for (const clip of clips) {
    const where = entry('clip', clip.id);
    common('clip', clip);
    text(where, clip.caption, 'caption');
    if (clip.steps.length === 0) problems.push(`${where}: no steps for the text alternative`);
    clip.steps.forEach((step, i) => {
      text(`${where} step ${i + 1}`, step, 'text');
    });
    if (!sameViewport(clip.viewport, VIEWPORT)) {
      problems.push(`${where}: the viewport is not ${VIEWPORT.width} by ${VIEWPORT.height}`);
    }
  }
  // Each theme loads one side of every shot and every clip's poster (Q-1162).
  const stills = shots.length + clips.length;
  if (stills > LANDING_BUDGET.stillsPerTheme) {
    problems.push(
      `${stills} stills per theme (shots and posters) is over the budget of ${LANDING_BUDGET.stillsPerTheme}`,
    );
  }
  if (clips.length > LANDING_BUDGET.clips) {
    problems.push(`${clips.length} clips is over the budget of ${LANDING_BUDGET.clips}`);
  }
  return problems;
}

/**
 * WP-1006 AC4 (WCAG 1.2.5): every clip has its narration, and every step the capture scripts for
 * it has a narration line, in the same order, so no step is silent.
 */
export function narrationProblems(
  clips: readonly ClipEntry[],
  narrations: ReadonlyMap<string, Narration>,
  scripted: Readonly<Record<string, readonly string[]>>,
): string[] {
  const problems: string[] = [];
  for (const clip of clips) {
    const narration = narrations.get(clip.id);
    if (narration === undefined) {
      problems.push(`clip ${clip.id}: no narration file narration/${clip.id}.yaml`);
      continue;
    }
    const before = problems.length;
    const lines = narration.lines.map((line) => line.step);
    const steps = scripted[clip.id] ?? [];
    for (const step of steps.filter((s) => !lines.includes(s))) {
      problems.push(`clip ${clip.id}: the scripted step ${step} has no narration line`);
    }
    for (const step of lines.filter((s) => !steps.includes(s))) {
      problems.push(`clip ${clip.id}: the narration line ${step} has no scripted step`);
    }
    if (problems.length === before && JSON.stringify(lines) !== JSON.stringify(steps)) {
      problems.push(`clip ${clip.id}: the narration lines are not in the scripted steps' order`);
    }
  }
  return problems;
}

/** Hosts reserved for documentation by RFC 2606 (and RFC 6761 for localhost). */
export function isReservedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || /\.(?:test|example|invalid|localhost)$/.test(h)) return true;
  return /(?:^|\.)example\.(?:com|net|org)$/.test(h);
}

const URL_HOST = /\b[a-z][a-z0-9+.-]*:\/\/([^/\s:'"?#<>]+)/gi;
const EMAIL_HOST = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;

/** Hosts named in a text, from URLs and email addresses. */
export function hostsIn(text: string): string[] {
  return [
    ...[...text.matchAll(URL_HOST)].map((m) => m[1] ?? ''),
    ...[...text.matchAll(EMAIL_HOST)].map((m) => m[1] ?? ''),
  ];
}

/** Keys whose values are secrets; their value must be empty or absent. */
const SECRET_KEY = /pass(?:word|phrase)|secret|token|api[-_]?key|private[-_]?key|credential/i;
/** Keys that name a partner by its code. */
const PARTNER_KEY = /^(?:partner|fixedFromPartner|fixedToPartner|toPartner|fromPartner)$/;

export interface InventedInput {
  /** The tenant's data before capture: the kit's bundle content, entity type to records. */
  content: Readonly<Record<string, readonly unknown[]>>;
  /** The kit's sample files, by name. */
  samples: readonly { name: string; text: string }[];
  /** The text the capture shows or writes: the shot and clip lists' alt texts, captions, steps. */
  texts: readonly string[];
}

/** Walks a value, calling `visit` with each string and the key it sits under. */
function walk(
  value: unknown,
  visit: (text: string, key: string, path: string) => void,
  key = '',
  path = '',
) {
  if (typeof value === 'string') visit(value, key, path);
  else if (Array.isArray(value)) {
    value.forEach((v, i) => {
      walk(v, visit, key, `${path}[${i}]`);
    });
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) walk(v, visit, k, path === '' ? k : `${path}.${k}`);
  }
}

const recordsOf = (content: InventedInput['content'], type: string) =>
  (content[type] ?? []) as readonly Record<string, unknown>[];

/** Problems with the data the capture shows; empty when everything is invented. */
export function inventedDataProblems(input: InventedInput): string[] {
  const problems: string[] = [];
  const partners = new Set(recordsOf(input.content, 'partners').map((p) => String(p.code)));
  for (const code of partners) {
    if (!code.startsWith('KIT-')) problems.push(`partners: ${code} is not a starter kit partner`);
  }
  const host = (where: string, text: string) => {
    for (const h of hostsIn(text)) {
      if (!isReservedHost(h)) problems.push(`${where}: host ${h} is outside RFC 2606`);
    }
  };
  for (const [type, records] of Object.entries(input.content)) {
    walk(records, (text, key, path) => {
      const where = `${type}${path.startsWith('[') ? '' : '.'}${path}`;
      host(where, text);
      if (SECRET_KEY.test(key) && text.trim() !== '')
        problems.push(`${where}: holds a secret value`);
      if (PARTNER_KEY.test(key) && !partners.has(text)) {
        problems.push(`${where}: partner ${text} is not a starter kit partner`);
      }
    });
  }
  for (const grammar of recordsOf(input.content, 'grammars')) {
    if (grammar.editype === 'x12' && !String(grammar.messageType).startsWith('ZZ')) {
      problems.push(
        `grammars: ${String(grammar.code)} is an X12 transaction set, not the invented one`,
      );
    }
  }
  for (const profile of recordsOf(input.content, 'envelopeProfiles')) {
    const ids = (profile.settings as { functionalIds?: Record<string, string> } | undefined)
      ?.functionalIds;
    for (const set of Object.keys(ids ?? {})) {
      if (!set.startsWith('ZZ')) {
        problems.push(`envelopeProfiles: ${String(profile.code)} names the X12 set ${set}`);
      }
    }
  }
  for (const sample of input.samples) {
    host(`sample ${sample.name}`, sample.text);
    for (const m of sample.text.matchAll(/(?:^|[~\n])\s*ST\*([^*~]+)\*/g)) {
      if (!(m[1] ?? '').startsWith('ZZ')) {
        problems.push(`sample ${sample.name}: holds the X12 transaction set ${m[1]}`);
      }
    }
  }
  for (const text of input.texts) {
    host(`text "${text}"`, text);
    const set = /\b(?:X12|transaction set)\s+(\d{3})\b/i.exec(text);
    if (set) problems.push(`text "${text}": names the X12 transaction set ${set[1]}`);
  }
  return problems;
}

/** The text the lists show or write, for the invented data check. */
export const listTexts = (shots: readonly ShotEntry[], clips: readonly ClipEntry[]): string[] => [
  ...shots.flatMap((s) => [s.alt, s.route, s.reach ?? '']),
  ...clips.flatMap((c) => [c.caption, c.route, ...c.steps]),
];

/**
 * The kit's sources as the invented data check reads them, straight from packages/starter-kit
 * (kit/*.json, the mapping scripts and the sample files), without building the bundle.
 */
export function kitSources(packageDir: string): Omit<InventedInput, 'texts'> {
  const kit = join(packageDir, 'kit');
  const json = (name: string) => JSON.parse(readFileSync(join(kit, name), 'utf8')) as unknown[];
  const content: Record<string, unknown[]> = {
    partners: json('partners.json'),
    partnerGroups: json('partner-groups.json'),
    envelopeProfiles: json('envelope-profiles.json'),
    channels: json('channels.json'),
    routes: json('routes.json'),
    rules: json('rules.json'),
    codeLists: json('code-lists.json'),
    grammars: (json('grammars.json') as { sample: string; messageType: string }[]).map((g) => ({
      code: `${g.sample.split('/')[0]}/${g.messageType}`,
      editype: g.sample.split('/')[0],
      messageType: g.messageType,
    })),
    mappings: (json('mappings.json') as { code: string; folder: string }[]).map((m) => ({
      code: m.code,
      source: readFileSync(join(kit, 'mappings', m.folder, 'mapping.ts'), 'utf8'),
    })),
  };
  const samplesDir = join(packageDir, 'samples');
  const samples = readdirSync(samplesDir)
    .sort()
    .flatMap((folder) =>
      readdirSync(join(samplesDir, folder))
        .sort()
        .map((name) => ({
          name: `${folder}/${name}`,
          text: readFileSync(join(samplesDir, folder, name), 'utf8'),
        })),
    );
  return { content, samples };
}

/**
 * SPEC-Q-1218 (answered): the capture runs locally, with `pnpm landing:shots`. The reason it
 * refuses to start in `env` (a CI environment), or undefined when it may run.
 */
export function ciRefusal(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const set = ['CI', 'GITHUB_ACTIONS'].filter((name) => (env[name] ?? '') !== '');
  if (set.length === 0) return undefined;
  return `the landing capture runs locally only (${set.join(', ')} is set); run pnpm landing:shots on your machine`;
}
