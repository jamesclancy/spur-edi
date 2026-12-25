// Expectations and outbound checks of one scenario (specs/holdout-format.md "Manifest",
// "Outbound checks"). Every symptom names channels, entry numbers, match fields and states from
// the manifest, never payload content, file contents or expected values (section 17).

import { interchanges, parseEdi } from './compare/edi.ts';
import type { GrammarBook } from './compare/grammars.ts';
import { compareFiles } from './compare/index.ts';
import { CAPTURE_TOKEN } from './format2.ts';
import type { Manifest, Match } from './manifest.ts';
import type { ArtifactView, OutboundFile } from './target.ts';

export type OutboundEntry = NonNullable<Manifest['expect']['outbound']>[number];

/** `*` and `?` name globs as a regular expression over the whole name. */
export function globToRegExp(glob: string): RegExp {
  const body = glob
    .split('')
    .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}$`, 's');
}

const MATCH_KEYS = [
  'kind',
  'direction',
  'filename',
  'messageType',
  'businessRef',
  'controlRef',
  'channel',
  // Format 2, by a capture only (Q-550).
  'id',
] as const;
/** Values that may come from payload content are named but not shown. */
const HIDDEN = new Set(['businessRef', 'controlRef', 'id']);

export function matches(artifact: ArtifactView, match: Match): boolean {
  return MATCH_KEYS.every((k) => match[k] === undefined || artifact[k] === match[k]);
}

/**
 * `kind=file direction=in filename=x`, for symptoms. A field given by a capture shows as
 * `(captured)`, never its value (CR-037 section 7).
 */
export function describeMatch(match: Match): string {
  const parts = MATCH_KEYS.filter((k) => match[k] !== undefined).map((k) =>
    CAPTURE_TOKEN.test(match[k] as string)
      ? `${k}=(captured)`
      : HIDDEN.has(k)
        ? `${k}=(given)`
        : `${k}=${match[k]}`,
  );
  return parts.length === 0 ? '(any)' : parts.join(' ');
}

function countSymptom(what: string, count: number | undefined, got: number): string | undefined {
  if (count === undefined ? got >= 1 : got === count) return undefined;
  const want =
    count === undefined ? 'at least 1 match' : `${count} match${count === 1 ? '' : 'es'}`;
  return `${what}: expected ${want}, got ${got}`;
}

/** Resolves the capture tokens of a match (format 2); the identity for format 1. */
export type Resolve = (match: Match) => Match;
const asGiven: Resolve = (match) => match;

/**
 * Unmet artifact, acknowledgement and error expectations (AC5). `resolve` replaces capture tokens
 * in match fields by their values; symptoms describe the match as given.
 */
export function artifactSymptoms(
  manifest: Pick<Manifest, 'expect'>,
  artifacts: ArtifactView[],
  resolve: Resolve = asGiven,
): string[] {
  const out: string[] = [];
  const matching = (match: Match) => {
    const resolved = resolve(match);
    return artifacts.filter((a) => matches(a, resolved));
  };
  for (const e of manifest.expect.artifacts ?? []) {
    const found = matching(e.match);
    const what = `artifact ${describeMatch(e.match)}`;
    const counted = countSymptom(what, e.count, found.length);
    if (counted !== undefined) {
      out.push(counted);
      continue;
    }
    for (const a of found) {
      if (e.status !== undefined && a.status !== e.status) {
        const code = a.errorCode === undefined ? '' : ` (${a.errorCode})`;
        out.push(`${what} status expected ${e.status}, got ${a.status}${code}`);
        break;
      }
      if (e.stage !== undefined && a.stage !== e.stage) {
        out.push(`${what} stage expected ${e.stage}, got ${a.stage}`);
        break;
      }
    }
  }
  for (const e of manifest.expect.acks ?? []) {
    const found = matching(e.match);
    const what = `acknowledgement of artifact ${describeMatch(e.match)}`;
    const counted = countSymptom(what, e.count, found.length);
    if (counted !== undefined) {
      out.push(counted);
      continue;
    }
    const wrong = found.find((a) => a.ackState !== e.ackState);
    if (wrong !== undefined) out.push(`${what} expected ${e.ackState}, got ${wrong.ackState}`);
  }
  for (const e of manifest.expect.errors ?? []) {
    const found = matching(e.match).filter(
      (a) =>
        a.errorCode === e.code && (e.tenantCode === undefined || a.tenantCode === e.tenantCode),
    );
    const counted = countSymptom(
      `error ${e.code} on artifact ${describeMatch(e.match)}`,
      e.count,
      found.length,
    );
    if (counted !== undefined) out.push(counted);
  }
  return out;
}

export type Outbound = ReadonlyMap<string, readonly OutboundFile[]>;

/** Which produced file each `expect.outbound` entry took, and the symptoms of those not met. */
export interface OutboundMatch {
  symptoms: string[];
  /**
   * Per channel, the files the entries took, by identity: an AS2 stub outbox can hold two sends
   * under one name, and each is a file of its own (WP-314c).
   */
  used: Map<string, Set<OutboundFile>>;
}

/** An `expect.outbound` entry's `http` check (CR-037 section 8). */
export interface HttpCheck {
  method?: string | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
}

/**
 * Why a captured request does not meet an entry's `http` check; undefined when it does. Header
 * names are compared case-insensitively; the reason names the method and header names only,
 * never a header value (CR-037 sections 8 and 15).
 */
export function httpMismatch(file: OutboundFile, check: HttpCheck): string | undefined {
  if (file.http === undefined) return 'was not captured from an http request';
  if (check.method !== undefined && file.http.method !== check.method) {
    return `was sent with method ${file.http.method}, expected ${check.method}`;
  }
  const sent = new Map(Object.entries(file.http.headers).map(([k, v]) => [k.toLowerCase(), v]));
  for (const [name, pattern] of Object.entries(check.headers ?? {})) {
    const value = sent.get(name.toLowerCase());
    if (value === undefined) return `was sent without header ${name.toLowerCase()}`;
    if (!globToRegExp(pattern).test(value)) {
      return `was sent with header ${name.toLowerCase()} not matching`;
    }
  }
  return undefined;
}

/**
 * Each `expect.outbound` entry takes one produced file on its channel whose name matches and
 * which compares equal (format "Outbound checks" 1).
 */
export function outboundSymptoms(
  manifest: Pick<Manifest, 'expect'>,
  outbound: Outbound,
  expected: readonly Uint8Array[],
  grammars?: GrammarBook,
): OutboundMatch {
  const symptoms: string[] = [];
  const used = new Map<string, Set<OutboundFile>>();
  (manifest.expect.outbound ?? []).forEach((entry, i) => {
    const taken = used.get(entry.channel) ?? new Set<OutboundFile>();
    used.set(entry.channel, taken);
    const name = globToRegExp(entry.name);
    const candidates = (outbound.get(entry.channel) ?? []).filter(
      (f) => name.test(f.name) && !taken.has(f),
    );
    const label = `expected outbound file ${i + 1} on channel ${entry.channel}`;
    if (candidates.length === 0) {
      symptoms.push(`${label} not found`);
      return;
    }
    let reason = '';
    for (const file of candidates) {
      // CR-037 sections 8 and 14: format 2 entries may carry `http`, `order` and `grammar`.
      const extra = entry as { order?: 'strict' | 'unordered'; grammar?: string; http?: HttpCheck };
      const http = extra.http === undefined ? undefined : httpMismatch(file, extra.http);
      if (http !== undefined) {
        reason ||= http;
        continue;
      }
      const result = compareFiles(file.bytes, expected[i] ?? new Uint8Array(), entry.compare, {
        ...(entry.ignore === undefined ? {} : { ignore: entry.ignore }),
        ...(extra.order === undefined ? {} : { order: extra.order }),
        ...(extra.grammar === undefined ? {} : { grammar: extra.grammar }),
        ...(grammars === undefined ? {} : { grammars }),
      });
      if (result.equal) {
        taken.add(file);
        return;
      }
      reason ||= result.reason;
    }
    symptoms.push(`${label} ${reason}`);
  });
  return { symptoms, used };
}

/**
 * The checks made once every expectation holds and the tenant is idle (format "Outbound checks"):
 * no file outside `expect.outbound` and `expect.extraOutbound` (AC3a), and no repeated control
 * numbers.
 */
export function finalOutboundSymptoms(
  manifest: Pick<Manifest, 'expect'>,
  outbound: Outbound,
  used: Map<string, Set<OutboundFile>>,
): string[] {
  const out: string[] = [];
  const entries = manifest.expect.outbound ?? [];
  const extras = manifest.expect.extraOutbound ?? [];
  for (const [channel, files] of [...outbound.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    let unexpected = 0;
    for (const file of files) {
      if (used.get(channel)?.has(file)) continue;
      const again = entries.findIndex(
        (e) => e.channel === channel && globToRegExp(e.name).test(file.name),
      );
      if (again !== -1) {
        out.push(
          `expected outbound file ${again + 1} on channel ${channel} delivered more than once`,
        );
      } else if (
        !extras.some((e) => e.channel === channel && globToRegExp(e.name).test(file.name))
      ) {
        unexpected++;
      }
    }
    if (unexpected > 0) {
      out.push(
        `${unexpected} unexpected outbound file${unexpected === 1 ? '' : 's'} on channel ${channel}`,
      );
    }
  }
  out.push(...controlNumberSymptoms([...outbound.values()].flat()));
  return out;
}

const repeats = (values: string[]): boolean => new Set(values).size !== values.length;

/** Format "Outbound checks" 2: control numbers per receiver and standard, and per interchange. */
export function controlNumberSymptoms(files: readonly OutboundFile[]): string[] {
  const out = new Set<string>();
  const byReceiver = new Map<string, string[]>();
  for (const file of files) {
    const parsed = parseEdi(Buffer.from(file.bytes).toString('utf8'));
    if (parsed === undefined) continue;
    for (const ic of interchanges(parsed)) {
      const key = `${ic.standard}\u0000${ic.receiver}`;
      byReceiver.set(key, [...(byReceiver.get(key) ?? []), ic.control]);
      if (repeats(ic.groups))
        out.add(`an outbound ${ic.standard} interchange repeats a group control number`);
      if (repeats(ic.messages)) {
        out.add(`an outbound ${ic.standard} interchange repeats a message control number`);
      }
    }
  }
  for (const [key, controls] of byReceiver) {
    if (repeats(controls)) {
      out.add(
        `two outbound ${key.split('\u0000')[0]} interchanges to one receiver share a control number`,
      );
    }
  }
  return [...out];
}

/** Section 8 states in which an artifact is still being worked on. */
export function busy(artifacts: readonly ArtifactView[]): boolean {
  return artifacts.some((a) => a.status === 'queued' || a.status === 'processing');
}
