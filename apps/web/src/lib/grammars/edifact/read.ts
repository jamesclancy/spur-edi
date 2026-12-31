// Reads a UN/EDIFACT directory download in the browser (WP-917): unpacks the picked files, works
// out the release from the member names, and hands the members to the shared parser (WP-915).
// The message names come from the user's own file and stay in that browser (Q-1095).
import { SpurError } from '@spur/domain';
import {
  type GeneratedPack,
  generatePack,
  parseDirectory,
  RELEASES,
  type ReleaseConfig,
  readDirectoryMembers,
} from '@spur/edifact-directory';
import { type IgnoredEntry, type Member, type PickedFile, unpack } from './archive';
import {
  DEFAULT_LIMITS,
  type ReadLimits,
  type RefusalReason,
  refusalReason,
  refuse,
} from './limits';

export interface MessageEntry {
  /** Grammar message type, e.g. `ZZORDR_D01B`. */
  messageType: string;
  /** Six-letter message type, e.g. `ZZORDR`. */
  type: string;
  name: string;
}

export interface SkippedEntry extends MessageEntry {
  /** Segments it uses that no file of the release defines (UGH, UGT; Q-1117). */
  segments: string[];
}

export type DirectoryRead =
  | {
      kind: 'ok';
      release: string;
      label: string;
      messages: MessageEntry[];
      skipped: SkippedEntry[];
      ignored: IgnoredEntry[];
    }
  | {
      /** D.01B without the D.96A service files: pick the D.96A download as well (Q-1117). */
      kind: 'needs-borrowed';
      release: string;
      from: string;
      /** Archives of the other download that hold them, e.g. `PART4_D.ZIP`, `UNSL.ZIP`. */
      archives: string[];
      /** Members still missing, e.g. `D422_D.96A`, `UNSL.96A`. */
      members: string[];
      ignored: IgnoredEntry[];
    }
  | { kind: 'refused'; reason: RefusalReason; message: string; missing?: string[] };

/** One grammar and the code lists it uses, as the files WP-915 generates. */
export interface BuiltMessage {
  messageType: string;
  grammar: string;
  /** Code list file path (`codes/edifact_1001.json`) to its content. */
  codeLists: Record<string, string>;
}

const messagePattern = (config: ReleaseConfig): RegExp =>
  new RegExp(`^[A-Z]{6}_${config.version}\\.${config.release}$`);

/** The release the member names belong to; a release that borrows from another one wins. */
export function detectRelease(keys: readonly string[]): ReleaseConfig {
  const found = Object.values(RELEASES).filter((config) => {
    const message = messagePattern(config);
    const segments = `${config.layout.segments}.${config.release}`;
    return keys.some((key) => key === segments || message.test(key));
  });
  const lenders = new Set(found.map((config) => config.borrowed?.release));
  const releases = found.filter((config) => !lenders.has(config.id));
  if (releases.length === 1) return releases[0] as ReleaseConfig;
  const known = Object.values(RELEASES)
    .map((config) => config.label)
    .join(' or ');
  return refuse(
    'unknown-release',
    releases.length === 0
      ? `these files are not a ${known}`
      : `these files hold more than one release (${releases.map((c) => c.id).join(', ')}): pick one`,
  );
}

/** The members the release reads, by name; two different files of one name are refused. */
// SPEC-Q-1139: equal duplicates are read once, different ones refused; other releases dropped.
function selectMembers(members: readonly Member[], config: ReleaseConfig): Map<string, Uint8Array> {
  const suffix = `.${config.release}`;
  const borrowed = new Set(config.borrowed?.members ?? []);
  const selected = new Map<string, Member>();
  for (const member of members) {
    if (!member.key.endsWith(suffix) && !borrowed.has(member.key)) continue;
    const seen = selected.get(member.key);
    if (seen === undefined) selected.set(member.key, member);
    else if (!sameBytes(seen.bytes, member.bytes)) {
      refuse(
        'duplicate-name',
        `${seen.source} and ${member.source} are different files of the same name`,
        member.key,
      );
    }
  }
  return new Map([...selected].map(([key, member]) => [key, member.bytes]));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** A directory that was read, holding its generated grammars until it is dropped. */
export class DirectorySession {
  constructor(
    readonly config: ReleaseConfig,
    private readonly pack: GeneratedPack,
  ) {}

  /** The grammar of one message and the code lists it names. */
  build(messageType: string): BuiltMessage {
    const grammar = this.pack.files.get(`${messageType}.json`);
    if (grammar === undefined) {
      throw new SpurError('NOT_FOUND', `the ${this.config.id} directory has no ${messageType}`);
    }
    const codeLists: Record<string, string> = {};
    for (const code of [...codesOf(JSON.parse(grammar))].sort()) {
      const path = `codes/${code}.json`;
      const content = this.pack.files.get(path);
      if (content !== undefined) codeLists[path] = content;
    }
    return { messageType, grammar, codeLists };
  }
}

/** Every code list id a grammar's fields name (`codes`). */
function codesOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) codesOf(item, found);
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'codes' && typeof item === 'string') found.add(item);
      else codesOf(item, found);
    }
  }
  return found;
}

/** Reads the picked files. Refusals come back as a result; nothing is thrown at the caller. */
export function readDirectory(
  files: readonly PickedFile[],
  limits: ReadLimits = DEFAULT_LIMITS,
): { read: DirectoryRead; session?: DirectorySession } {
  try {
    const { members, ignored } = unpack(files, limits);
    const config = detectRelease(members.map((member) => member.key));
    const selected = selectMembers(members, config);
    const missing = (config.borrowed?.members ?? []).filter((name) => !selected.has(name));
    if (config.borrowed !== undefined && missing.length > 0) {
      const archives = config.downloads.find((download) => download.members)?.members ?? [];
      return {
        read: {
          kind: 'needs-borrowed',
          release: config.id,
          from: config.borrowed.release,
          archives,
          members: missing,
          ignored,
        },
      };
    }
    const directory = parseDirectory(readDirectoryMembers(selected, config));
    const pack = generatePack(directory, config);
    const names = new Map(directory.messages.map((m) => [`${m.type}_${config.id}`, m]));
    const entry = (messageType: string): MessageEntry => {
      const message = names.get(messageType);
      return { messageType, type: message?.type ?? '', name: message?.name ?? '' };
    };
    return {
      read: {
        kind: 'ok',
        release: config.id,
        label: config.label,
        messages: pack.messages.map(entry),
        skipped: pack.skipped.map((s) => ({ ...entry(s.message), segments: s.segments })),
        ignored,
      },
      session: new DirectorySession(config, pack),
    };
  } catch (error) {
    return { read: toRefusal(error) };
  }
}

function toRefusal(error: unknown): DirectoryRead {
  const reason = refusalReason(error);
  if (reason !== undefined && error instanceof SpurError) {
    return { kind: 'refused', reason, message: error.message };
  }
  if (error instanceof SpurError && error.code === 'NOT_FOUND') {
    const missing = error.details?.missing;
    return {
      kind: 'refused',
      reason: 'missing-members',
      message: error.message,
      ...(Array.isArray(missing) ? { missing: missing.map(String) } : {}),
    };
  }
  if (error instanceof SpurError) {
    return { kind: 'refused', reason: 'parse-failed', message: error.message };
  }
  return {
    kind: 'refused',
    reason: 'parse-failed',
    message: 'the directory files could not be read',
  };
}
