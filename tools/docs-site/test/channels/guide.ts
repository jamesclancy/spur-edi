// Readers of the channel guide pages (WP-905): sections by explicit anchor, links, tables, fenced
// settings examples, and the scan for host names, addresses and credentials in examples (AC4).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface GuidePage {
  /** Path relative to the guide root, e.g. `channels/sftp.md`. */
  path: string;
  text: string;
}

/** The pages under `channels/`, sorted. */
export function readChannelPages(guideDir: string): GuidePage[] {
  return readdirSync(join(guideDir, 'channels'))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => ({
      path: `channels/${name}`,
      text: readFileSync(join(guideDir, 'channels', name), 'utf8'),
    }));
}

const HEADING = /^(#{1,6})\s+(.*)$/;

/** Markdown outside fenced code blocks, line by line, with fence lines marked. */
function lines(text: string): { line: string; fenced: boolean }[] {
  let fenced = false;
  return text.split('\n').map((line) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return { line, fenced: true };
    }
    return { line, fenced };
  });
}

/**
 * The text of the section whose heading ends with `{#id}`: from that heading to the next heading
 * of the same or a higher level. Undefined when no heading carries the anchor.
 */
export function sectionText(text: string, id: string): string | undefined {
  const all = lines(text);
  const start = all.findIndex(
    ({ line, fenced }) => !fenced && HEADING.test(line) && line.trimEnd().endsWith(`{#${id}}`),
  );
  if (start === -1) return undefined;
  const depth = HEADING.exec(all[start]?.line ?? '')?.[1]?.length ?? 1;
  let end = all.length;
  for (let i = start + 1; i < all.length; i += 1) {
    const entry = all[i];
    if (entry === undefined || entry.fenced) continue;
    const match = HEADING.exec(entry.line);
    if (match !== null && (match[1]?.length ?? 7) <= depth) {
      end = i;
      break;
    }
  }
  return all
    .slice(start, end)
    .map((entry) => entry.line)
    .join('\n');
}

/** Every explicit heading anchor of a page, outside code blocks. */
export function headingAnchors(text: string): string[] {
  return lines(text)
    .filter(({ line, fenced }) => !fenced && HEADING.test(line))
    .map(({ line }) => /\{#([A-Za-z0-9][A-Za-z0-9_-]*)\}\s*$/.exec(line)?.[1])
    .filter((id): id is string => id !== undefined);
}

/** Link targets of inline Markdown links, in order. */
export function linkTargets(text: string): string[] {
  return [...text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1] as string);
}

/** Code spans of one table row's cells, or the plain cell text when a cell has none. */
function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

const unquote = (cell: string): string => /^`([^`]*)`$/.exec(cell)?.[1] ?? cell;

/** The body rows of the first table in `text`, each as unquoted cells. */
export function tableRows(text: string): string[][] {
  const rows = text.split('\n').filter((line) => /^\s*\|/.test(line));
  return rows
    .slice(2)
    .map(cells)
    .map((row) => row.map(unquote));
}

export interface SettingsExample {
  page: string;
  type: string;
  direction: 'in' | 'out';
  body: string;
}

/** Fenced blocks whose info string is `json <type> <in|out>`: settings examples. */
export function settingsExamples(page: GuidePage): SettingsExample[] {
  const found: SettingsExample[] = [];
  const re = /^```json ([a-z0-9-]+) (in|out)\n([\s\S]*?)^```$/gm;
  for (const m of page.text.matchAll(re)) {
    found.push({
      page: page.path,
      type: m[1] as string,
      direction: m[2] as 'in' | 'out',
      body: m[3] as string,
    });
  }
  return found;
}

// --- AC4: host names, addresses and credentials --------------------------------------------

/** RFC 2606 names: the reserved top-level names and the three example second-level names. */
export function isReservedHostName(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost') return true;
  if (/\.(?:example|test|invalid|localhost)$/.test(name)) return true;
  if (/^(?:example|test|invalid)$/.test(name)) return true;
  return /(?:^|\.)example\.(?:com|net|org)$/.test(name);
}

const DOC_V4 = [/^192\.0\.2\.\d{1,3}$/, /^198\.51\.100\.\d{1,3}$/, /^203\.0\.113\.\d{1,3}$/];

/** RFC 5737 IPv4 or RFC 3849 IPv6 documentation addresses. */
export function isDocumentationAddress(address: string): boolean {
  if (DOC_V4.some((re) => re.test(address))) return true;
  return /^2001:db8(?::|$)/i.test(address);
}

/** Words that mark an invented credential in an example. */
const FAKE_MARKER = /example|fake|not-a-real|not-real|dev-only|placeholder|\.\.\.|^<.+>$/i;

const SECRET_LABEL =
  /(?:password|passphrase|apiKey|api-key|hmacKey|clientSecret|secretAccessKey|accessKeyId|token|Bearer)["']?\s*[:=]?\s*["']?([A-Za-z0-9_+/=.<>-]{3,})/g;

/**
 * Problems with the hosts, addresses and credentials in a page: URL hosts, mail domains and
 * `host` settings must be RFC 2606 names or documentation addresses; a bare IPv4 address must be
 * a documentation address unless it is a range (a CIDR); credentials must look invented.
 */
export function exampleProblems(page: GuidePage): string[] {
  const problems: string[] = [];
  const at = (index: number) => page.text.slice(0, index).split('\n').length;
  const host = (value: string, index: number, what: string) => {
    const bare = value.replace(/^\[|\]$/g, '');
    if (isReservedHostName(bare) || isDocumentationAddress(bare)) return;
    problems.push(
      `${page.path}:${at(index)}: ${what} ${value} is not an RFC 2606 name or a documentation address`,
    );
  };
  for (const m of page.text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(\[[^\]]+\]|[^/\s:)`'"<>{}]+)/gi)) {
    host(m[1] as string, m.index, 'URL host');
  }
  for (const m of page.text.matchAll(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g)) {
    host(m[1] as string, m.index, 'mail domain');
  }
  for (const m of page.text.matchAll(/["']?(?:host|hostname)["']?\s*:\s*["']([^"']+)["']/g)) {
    host(m[1] as string, m.index, 'host setting');
  }
  for (const m of page.text.matchAll(/(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.]|\/\d)/g)) {
    host(m[1] as string, m.index, 'address');
  }
  // IPv6: a run of hex groups with `::`, or exactly eight groups. Times (`10:26:53`) and colon
  // separated fingerprints (32 groups) are neither.
  for (const m of page.text.matchAll(
    /(?<![\w:])([0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,})(?![\w:]|\/\d)/gi,
  )) {
    const value = m[1] as string;
    const groups = value.split(':').length;
    if (value.includes('::') ? groups <= 8 : groups === 8) host(value, m.index, 'address');
  }
  for (const m of page.text.matchAll(SECRET_LABEL)) {
    const value = m[1] as string;
    if (!FAKE_MARKER.test(value) && /[0-9]/.test(value) && value.length >= 8) {
      problems.push(`${page.path}:${at(m.index)}: credential ${value} does not look invented`);
    }
  }
  for (const m of page.text.matchAll(/\bAKIA[0-9A-Z]{16}\b/g)) {
    if (!m[0].includes('EXAMPLE')) problems.push(`${page.path}:${at(m.index)}: access key id`);
  }
  return problems;
}

// --- Local twins -----------------------------------------------------------------------------

/** A section claims a local twin when it mentions one and does not say there is none. */
export const claimsLocalTwin = (text: string): boolean =>
  /local twin/i.test(text) && !/no local twin/i.test(text);

/**
 * Problems with the local twin claims of type sections: a section may claim a twin only for a type
 * the local worker registers, and a section for any other type must say it has no local twin.
 */
export function twinClaimProblems(
  sections: readonly { type: string; text: string }[],
  registered: readonly string[],
): string[] {
  const problems: string[] = [];
  for (const { type, text } of sections) {
    const claims = claimsLocalTwin(text);
    if (claims && !registered.includes(type)) {
      problems.push(`${type}: claims a local twin, but the local worker does not register it`);
    }
    if (!registered.includes(type) && !/no local twin/i.test(text)) {
      problems.push(`${type}: the local worker does not register it; say it has no local twin`);
    }
  }
  return problems;
}
