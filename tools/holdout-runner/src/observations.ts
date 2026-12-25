// Observations of format 2 (CR-037 section 13, WP-314h): artifact events, archive copies, remote
// files after pickup, runs and channel health. Symptoms name entry numbers, channels, match fields,
// codes, levels and states only: never an event message or data value, an archive key or a remote
// path or name (section 17 reporting rule, WP-314h AC6).

import { describeMatch, globToRegExp, matches, type Resolve } from './checks.ts';
import type { GrammarBook } from './compare/grammars.ts';
import { compareFiles } from './compare/index.ts';
import type { Expect2 } from './format2.ts';
import type { ArtifactView, EventView, Session } from './target.ts';

type Entry<K extends keyof Expect2> = NonNullable<Expect2[K]>[number];
export type EventsEntry = Entry<'events'>;
export type ArchivesEntry = Entry<'archives'>;
export type RemoteEntry = Entry<'remote'>;
export type RunsEntry = Entry<'runs'>;
export type ChannelsEntry = Entry<'channels'>;

/** The observation keys of `expect`, in the order their symptoms are listed. */
export type Observations = Pick<
  Partial<Expect2>,
  'events' | 'archives' | 'remote' | 'runs' | 'channels'
>;

export interface ObservationEnv {
  session: Session;
  /** Reads a file of the scenario folder (`expect.archives[].file`). */
  file(rel: string): Promise<Uint8Array>;
  grammars?: GrammarBook;
  resolve: Resolve;
}

/** True when the expectations read artifact events, so artifacts are read with them. */
export const needsEvents = (e: Observations): boolean => (e.events ?? []).length > 0;

function countSymptom(what: string, count: number | undefined, got: number): string | undefined {
  if (count === undefined ? got >= 1 : got === count) return undefined;
  const want =
    count === undefined ? 'at least 1 match' : `${count} match${count === 1 ? '' : 'es'}`;
  return `${what}: expected ${want}, got ${got}`;
}

const unavailable = (key: string): string => `expect.${key} cannot be read on this target`;

function describeEvent(e: EventsEntry): string {
  const parts = [
    ...(e.code === undefined ? [] : [`code=${e.code}`]),
    ...(e.level === undefined ? [] : [`level=${e.level}`]),
    // The data keys and globs are the scenario's; values are never shown.
    ...(e.data === undefined ? [] : ['data=(given)']),
  ];
  return parts.length === 0 ? 'event' : `event ${parts.join(' ')}`;
}

/** An event meets an entry when its level and code are equal and each data glob matches. */
export function eventMatches(event: EventView, e: EventsEntry): boolean {
  if (e.level !== undefined && event.level !== e.level) return false;
  if (e.code !== undefined && event.code !== e.code) return false;
  return Object.entries(e.data ?? {}).every(([key, glob]) => {
    const value = event.data[key];
    return value !== undefined && globToRegExp(glob).test(value);
  });
}

/** `expect.events`: events of the artifacts each entry's match finds, counted over them all. */
export function eventSymptoms(
  entries: readonly EventsEntry[],
  artifacts: readonly ArtifactView[],
  resolve: Resolve,
): string[] {
  const out: string[] = [];
  for (const e of entries) {
    const match = resolve(e.match);
    const found = artifacts
      .filter((a) => matches(a, match))
      .flatMap((a) => (a.events ?? []).filter((ev) => eventMatches(ev, e)));
    const symptom = countSymptom(
      `${describeEvent(e)} on artifact ${describeMatch(e.match)}`,
      e.count,
      found.length,
    );
    if (symptom !== undefined) out.push(symptom);
  }
  return out;
}

/** `<name>.<artifactId>`, the second archive key form (section 7, WP-405b). */
const SECOND_FORM = /^(.*)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether an archive copy's name is a copy of a file whose name matches `glob`. */
export function archiveNameMatches(name: string, glob: string): boolean {
  const re = globToRegExp(glob);
  if (re.test(name)) return true;
  const base = SECOND_FORM.exec(name)?.[1];
  return base !== undefined && re.test(base);
}

async function archiveSymptoms(env: ObservationEnv, entries: readonly ArchivesEntry[]) {
  if (entries.length === 0) return [];
  const out: string[] = [];
  const archives = env.session.archives?.bind(env.session);
  if (archives === undefined) return [unavailable('archives')];
  const byChannel = new Map<string, Awaited<ReturnType<typeof archives>>>();
  for (const [i, e] of entries.entries()) {
    let copies = byChannel.get(e.channel);
    if (copies === undefined) {
      copies = await archives(e.channel);
      byChannel.set(e.channel, copies);
    }
    const found = copies.filter((c) => archiveNameMatches(c.name, e.name));
    const what = `archive entry ${i + 1} on channel ${e.channel}`;
    const counted = countSymptom(what, e.count, found.length);
    if (counted !== undefined) {
      out.push(counted);
      continue;
    }
    if (e.file === undefined || e.compare === undefined) continue;
    const expected = await env.file(e.file);
    // SPEC-Q-545 point 2: every matching copy must equal the expected file.
    for (const copy of found) {
      const result = compareFiles(await copy.read(), expected, e.compare, {
        ...(env.grammars === undefined ? {} : { grammars: env.grammars }),
      });
      if (!result.equal) {
        out.push(`${what} ${result.reason}`);
        break;
      }
    }
  }
  return out;
}

async function remoteSymptoms(env: ObservationEnv, entries: readonly RemoteEntry[]) {
  if (entries.length === 0) return [];
  const remote = env.session.remote?.bind(env.session);
  if (remote === undefined) return [unavailable('remote')];
  const out: string[] = [];
  for (const [i, e] of entries.entries()) {
    const names = await remote(e.channel, e.folder);
    const re = globToRegExp(e.name);
    const present = names.some((n) => re.test(n));
    const state = present ? 'present' : 'absent';
    if (state !== e.state) {
      const where = e.folder === undefined ? "the channel's folder" : 'the given folder';
      out.push(
        `remote entry ${i + 1} on channel ${e.channel}: expected ${e.state} in ${where}, got ${state}`,
      );
    }
  }
  return out;
}

// SPEC-Q-545 point 1: runs are read as the product records them; a scheduled poll that fails before
// its first file writes none.
async function runSymptoms(env: ObservationEnv, entries: readonly RunsEntry[]) {
  if (entries.length === 0) return [];
  const runs = env.session.runs?.bind(env.session);
  if (runs === undefined) return [unavailable('runs')];
  const all = await runs();
  const out: string[] = [];
  for (const e of entries) {
    const found = all.filter(
      (r) =>
        (e.match.trigger === undefined || r.trigger === e.match.trigger) &&
        (e.match.route === undefined || r.route === e.match.route),
    );
    const parts = [
      ...(e.match.trigger === undefined ? [] : [`trigger=${e.match.trigger}`]),
      ...(e.match.route === undefined ? [] : [`route=${e.match.route}`]),
    ];
    const what = `run ${parts.length === 0 ? '(any)' : parts.join(' ')}`;
    const counted = countSymptom(what, e.count, found.length);
    if (counted !== undefined) {
      out.push(counted);
      continue;
    }
    const wrong = found.find((r) => e.status !== undefined && r.status !== e.status);
    if (wrong !== undefined) out.push(`${what} status expected ${e.status}, got ${wrong.status}`);
  }
  return out;
}

async function channelSymptoms(env: ObservationEnv, entries: readonly ChannelsEntry[]) {
  if (entries.length === 0) return [];
  const health = env.session.channelHealth?.bind(env.session);
  if (health === undefined) return [unavailable('channels')];
  const out: string[] = [];
  for (const e of entries) {
    const h = await health(e.channel);
    const what = `channel ${e.channel}`;
    if (e.failures !== undefined) {
      const min = typeof e.failures === 'number' ? undefined : e.failures.min;
      const ok =
        typeof e.failures === 'number'
          ? h.consecutiveFailures === e.failures
          : h.consecutiveFailures >= e.failures.min;
      if (!ok) {
        const want = min === undefined ? String(e.failures) : `at least ${min}`;
        out.push(`${what} failures expected ${want}, got ${h.consecutiveFailures}`);
      }
    }
    if (e.lastSuccess !== undefined) {
      const got = h.lastSuccess ? 'set' : 'unset';
      if (got !== e.lastSuccess)
        out.push(`${what} lastSuccess expected ${e.lastSuccess}, got ${got}`);
    }
    if (e.errorCode !== undefined && h.lastErrorCode !== e.errorCode) {
      out.push(`${what} errorCode expected ${e.errorCode}, got ${h.lastErrorCode ?? 'none'}`);
    }
  }
  return out;
}

/**
 * The unmet observations of `e`, read once. `artifacts` are the tenant's artifacts as read with
 * their events (`needsEvents`).
 */
export async function observationSymptoms(
  env: ObservationEnv,
  e: Observations,
  artifacts: readonly ArtifactView[],
): Promise<string[]> {
  return [
    ...eventSymptoms(e.events ?? [], artifacts, env.resolve),
    ...(await archiveSymptoms(env, e.archives ?? [])),
    ...(await remoteSymptoms(env, e.remote ?? [])),
    ...(await runSymptoms(env, e.runs ?? [])),
    ...(await channelSymptoms(env, e.channels ?? [])),
  ];
}
