import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { findingsInLine, parseExceptions, type WordingException } from './landing/wording.ts';

/**
 * The clean-room scan (WP-911 deliverable 2, Gate G8 item 8): examples in the user guide, the
 * starter kit and the test fixtures of the EDIFACT directory import and the getting grammars guide
 * use invented data only. It fails on
 * - an X12 `ST` segment, or a grammar `transactionSetId`, whose transaction set id is not the
 *   invented sample's (ADR-012, Q-007, Q-1125);
 * - a host name outside RFC 2606 and an IPv4 address outside the RFC 5737 documentation ranges;
 * - a release-status phrase Q-1092 forbids ("production-ready", "v1.0", "released", ...).
 * The host, address and phrase rules are the landing wording check's (`landing/wording.ts`).
 * Allowed exceptions live in one file, `clean-room-exceptions.yaml`, each with a reason.
 */

/** Scanned paths, relative to the repository root: directories are walked, files read as they are. */
export const CLEAN_ROOM_ROOTS = [
  'docs/guide',
  'packages/starter-kit',
  // WP-917 and WP-918: the invented directory zips and the console import journey.
  'apps/web/test/edifact-zip-helpers.ts',
  'apps/web/test/edifact-directory-reader.test.ts',
  'apps/web/test/edifact-directory-worker.test.ts',
  'apps/web/test/grammar-edifact-import-lib.test.ts',
  'apps/web/test/grammar-new-edifact.test.tsx',
  'apps/web/e2e/journeys/13-edifact-import.spec.ts',
  // WP-919: the importer's invented test directory (ZZTEST) and the walkthrough over it.
  'tools/edifact-importer/test/helpers.ts',
  'tools/docs-site/test/walkthrough.ts',
  'tools/docs-site/test/grammars-sources.ts',
  'tools/docs-site/test/grammars.test.ts',
  'tools/docs-site/test/edifact-walkthrough.int.test.ts',
] as const;

/** The exceptions file, relative to the repository root. */
export const CLEAN_ROOM_EXCEPTIONS = 'tools/docs-site/clean-room-exceptions.yaml';

/** The invented X12 sample whose transaction set id is the only one allowed (Q-007). */
export const X12_SAMPLE = 'packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml';

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'dist-landing', 'coverage', '.turbo']);
const BINARY = /\.(?:png|jpe?g|gif|webp|webm|mp4|zip|gz|ico|woff2?|pdf|xlsx)$/i;

/** An X12 `ST` segment: `ST`, an element separator, the transaction set id, the same separator. */
const ST_SEGMENT = /(?<![A-Za-z0-9])ST([*|^!])([A-Za-z0-9]{2,6})\1/g;
/** A grammar's `transactionSetId` setting, in YAML, JSON or code. */
const SET_ID_SETTING = /\btransactionSetId["']?\s*[:=]\s*["']?([A-Za-z0-9]+)/g;
/**
 * A bare host name, such as `sftp.partner.de` in a channel setting; the wording check finds host
 * names in URLs and email addresses only. Lower case only, so code such as `mapping.Source` is
 * not a candidate; the last label decides whether it is a plausible top-level domain.
 */
const BARE_HOST = /(?<![\w.@/${-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,24})(?![\w(-])/g;
/**
 * Generic top-level domains a host name is likely to end in, and the private-use suffixes that
 * look like a real network (`.local`, `.internal`, ...). Any two-letter label is a country code.
 */
const GENERIC_TLDS = new Set(
  (
    'com net org info biz pro mobi asia tel travel jobs coop aero museum int edu gov mil ' +
    'io dev cloud ai co shop store online site tech xyz top club live news digital ' +
    'network systems solutions services company global group agency business center ' +
    'works tools software hosting link space website media blog trade market express ' +
    'local lan internal intranet corp home private'
  ).split(' '),
);
/** Two-letter endings that are file extensions or property names far more often than hosts. */
const CODE_SUFFIXES = new Set(
  'id js ts md sh py rb go db gz rs cs kt pl to at is in it as us or if do no on ok'.split(' '),
);
const RFC_2606_EXAMPLE = /(?:^|\.)example\.(?:com|net|org)$/i;

export interface CleanRoomFinding {
  file: string;
  line: number;
  text: string;
  reason: string;
}

/** Reads the invented sample's transaction set id from its grammar (`syntax.transactionSetId`). */
export function inventedTransactionSetId(repoRoot: string): string {
  const grammar = parse(readFileSync(join(repoRoot, X12_SAMPLE), 'utf8')) as {
    syntax?: { transactionSetId?: unknown };
  };
  const id = grammar.syntax?.transactionSetId;
  if (typeof id !== 'string' || id === '') {
    throw new Error(`${X12_SAMPLE}: no syntax.transactionSetId`);
  }
  return id;
}

function transactionSetFindings(
  line: string,
  allowedId: string,
): { text: string; reason: string }[] {
  const found: { text: string; reason: string }[] = [];
  for (const match of line.matchAll(ST_SEGMENT)) {
    if (match[2] !== allowedId) {
      found.push({
        text: match[0],
        reason: `X12 ST segment with transaction set id "${match[2]}"; only the invented "${allowedId}" is allowed (ADR-012)`,
      });
    }
  }
  for (const match of line.matchAll(SET_ID_SETTING)) {
    if (match[1] !== allowedId) {
      found.push({
        text: match[0],
        reason: `transaction set id "${match[1]}"; only the invented "${allowedId}" is allowed (ADR-012)`,
      });
    }
  }
  return found;
}

function bareHostFindings(line: string): { text: string; reason: string }[] {
  // A placeholder before the labels (`${tenant}.partner.de`) hides nothing: drop it first.
  const text = line.replace(/\$?\{[^}]*\}\./g, ' ');
  return [...text.matchAll(BARE_HOST)]
    .filter((m) => {
      const tld = m[1] ?? '';
      return tld.length === 2 ? !CODE_SUFFIXES.has(tld) : GENERIC_TLDS.has(tld);
    })
    .map((m) => m[0])
    .filter((name) => !RFC_2606_EXAMPLE.test(name))
    .map((name) => ({ text: name, reason: `host name "${name}" is not an RFC 2606 name` }));
}

const allowedBy = (exceptions: readonly WordingException[], file: string, text: string) =>
  exceptions.some(
    (e) =>
      e.text === text &&
      (e.file === undefined ||
        e.file === file ||
        (e.file.endsWith('/') && file.startsWith(e.file))),
  );

/**
 * Scans one file's text. `file` is the path relative to the repository root; an exception matches
 * its exact text, and its file when it names one (a name ending in `/` matches a directory).
 */
export function scanText(
  file: string,
  content: string,
  allowedId: string,
  exceptions: readonly WordingException[] = [],
): CleanRoomFinding[] {
  const findings: CleanRoomFinding[] = [];
  content.split('\n').forEach((line, index) => {
    const seen = new Set<string>();
    for (const found of [
      ...findingsInLine(line),
      ...bareHostFindings(line),
      ...transactionSetFindings(line, allowedId),
    ]) {
      if (seen.has(found.text)) continue;
      seen.add(found.text);
      if (!allowedBy(exceptions, file, found.text)) {
        findings.push({ file, line: index + 1, ...found });
      }
    }
  });
  return findings;
}

function listFiles(repoRoot: string, path: string, out: string[]): void {
  const full = join(repoRoot, path);
  if (!statSync(full).isDirectory()) {
    out.push(path);
    return;
  }
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIPPED_DIRS.has(entry.name)) continue;
    listFiles(repoRoot, `${path}/${entry.name}`, out);
  }
}

/** The files the scan reads, relative to the repository root and sorted. */
export function cleanRoomFiles(
  repoRoot: string,
  roots: readonly string[] = CLEAN_ROOM_ROOTS,
): { files: string[]; problems: string[] } {
  const files: string[] = [];
  const problems: string[] = [];
  for (const root of roots) {
    if (!existsSync(join(repoRoot, root))) {
      problems.push(`${root}: scanned path does not exist`);
      continue;
    }
    listFiles(repoRoot, root, files);
  }
  return { files: files.filter((f) => !BINARY.test(f)).sort(), problems };
}

export interface CleanRoomResult {
  files: string[];
  findings: CleanRoomFinding[];
  /** Problems with the scan itself: a missing path, a bad exceptions file, an unused exception. */
  problems: string[];
}

/** Scans the clean-room roots of a repository checkout against its exceptions file. */
export function scanCleanRoom(
  repoRoot: string,
  roots: readonly string[] = CLEAN_ROOM_ROOTS,
): CleanRoomResult {
  const listed = cleanRoomFiles(repoRoot, roots);
  const exceptionsPath = join(repoRoot, CLEAN_ROOM_EXCEPTIONS);
  const parsed = existsSync(exceptionsPath)
    ? parseExceptions(readFileSync(exceptionsPath, 'utf8'), CLEAN_ROOM_EXCEPTIONS)
    : { exceptions: [], problems: [] };
  const allowedId = inventedTransactionSetId(repoRoot);
  const findings: CleanRoomFinding[] = [];
  const used = new Set<WordingException>();
  for (const file of listed.files) {
    const content = readFileSync(join(repoRoot, file), 'utf8');
    if (content.includes('\u0000')) continue;
    for (const finding of scanText(file, content, allowedId)) {
      const match = parsed.exceptions.find((e) => allowedBy([e], file, finding.text));
      if (match) used.add(match);
      else findings.push(finding);
    }
  }
  const unused = parsed.exceptions
    .filter((e) => !used.has(e))
    .map((e) => `${CLEAN_ROOM_EXCEPTIONS}: exception "${e.text}" matches nothing; remove it`);
  return {
    files: listed.files,
    findings,
    problems: [...listed.problems, ...parsed.problems, ...unused],
  };
}

/** One line per finding, as `file:line: text: reason`. */
export function formatFinding(finding: CleanRoomFinding): string {
  return `${finding.file}:${finding.line}: ${finding.text}: ${finding.reason}`;
}
