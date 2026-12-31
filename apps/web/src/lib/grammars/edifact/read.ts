// Reads a UN/EDIFACT directory download in the browser (WP-917): unpacks the picked files, hands
// every member to WP-920's discovery, which alone decides the release, the layout and which
// member fills each role, then parses and generates through WP-915. This module keeps no list of
// releases, file names or borrowed members. Discovery's refusals become results the console can
// act on: "needs files" (add files in a second pick), "choose" (pass the choice back), or a
// refusal. The message names come from the user's own file and stay in that browser (Q-1095).
import { SpurError } from '@spur/domain';
import {
  type ChecksumResult,
  compareChecksums,
  type DiscoveryChoices,
  discoverDirectory,
  discoveryTexts,
  type GeneratedPack,
  generatePack,
  MEMBER_ROLES,
  type MemberRole,
  parseDirectory,
  releaseMetadata,
  type ServiceOrigin,
} from '@spur/edifact-directory';
import { type Hashable, type IgnoredEntry, type PickedFile, unpack } from './archive';
import { DEFAULT_LIMITS, type ReadLimits, type RefusalReason, refusalReason } from './limits';

export interface MessageEntry {
  /** Grammar message type, e.g. `ZZORDR_D99Z`. */
  messageType: string;
  /** Six-letter message type, e.g. `ZZORDR`. */
  type: string;
  name: string;
}

export interface SkippedEntry extends MessageEntry {
  /** Segments it uses that no input defines (WP-920 deliverable 4). */
  segments: string[];
}

/** A member discovery found for a role, as it lists candidates. */
export interface Candidate {
  name: string;
  source: string;
  release: string;
}

export interface ChecksumReport {
  /** Whether Spur knows published checksums for the release. */
  known: boolean;
  files: ChecksumResult[];
}

export type DirectoryRead =
  | {
      kind: 'ok';
      release: string;
      label: string;
      messages: MessageEntry[];
      skipped: SkippedEntry[];
      ignored: IgnoredEntry[];
      /** Where the syntax rules and the service code list came from (WP-920, Q-1144). */
      service: { syntaxRules: ServiceOrigin; serviceCodes: ServiceOrigin };
      /** Reported, never refused (deliverable 4). */
      checksums: ChecksumReport;
    }
  | {
      /** Roles with no member: add the files in a second pick and read again over all files. */
      kind: 'needs-files';
      release?: string;
      roles: string[];
      /** The member pattern discovery accepts, e.g. `<TYPE>_<version>.<release>`. */
      missing: string;
      /** Archives discovery says usually hold them. */
      archives: string[];
      /** Advice from discovery's known-release metadata; it never selects a file. */
      hint?: string;
      message: string;
      ignored: IgnoredEntry[];
    }
  | {
      /** Several candidates: pass `{ release }` or `{ members: { [choice]: source } }` back. */
      kind: 'choose';
      choice: 'release' | MemberRole;
      candidates: Candidate[];
      message: string;
      ignored: IgnoredEntry[];
    }
  | { kind: 'refused'; reason: RefusalReason; message: string };

/** One grammar and the code lists it uses, as the files WP-915 generates. */
export interface BuiltMessage {
  messageType: string;
  grammar: string;
  /** Code list file path (`codes/edifact_1001.json`) to its content. */
  codeLists: Record<string, string>;
}

export interface ReadOptions {
  limits?: ReadLimits;
  /** The user's answer to an earlier "choose" result, passed to discovery as is. */
  choices?: DiscoveryChoices;
}

/** A directory that was read, holding its generated grammars until it is dropped. */
export class DirectorySession {
  constructor(
    readonly release: string,
    private readonly pack: GeneratedPack,
  ) {}

  /** The grammar of one message and the code lists it names. */
  build(messageType: string): BuiltMessage {
    const grammar = this.pack.files.get(`${messageType}.json`);
    if (grammar === undefined) {
      throw new SpurError('NOT_FOUND', `the ${this.release} directory has no ${messageType}`);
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

/** SHA-256 in lower-case hex, with the browser's own Web Crypto. */
async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function checksums(files: readonly Hashable[], release: string): Promise<ChecksumReport> {
  const known = releaseMetadata(release).sources;
  const hashed = await Promise.all(
    files.map(async (f) => ({ name: f.name, sha256: await sha256(f.bytes) })),
  );
  return { known: known !== undefined, files: compareChecksums(hashed, known) };
}

/**
 * Reads the picked files: every file of the first pick and of any later one together, with the
 * user's choices if an earlier read asked for one. Refusals come back as a result; nothing is
 * thrown at the caller.
 */
export async function readDirectory(
  files: readonly PickedFile[],
  options: ReadOptions = {},
): Promise<{ read: DirectoryRead; session?: DirectorySession }> {
  let ignored: IgnoredEntry[] = [];
  try {
    const unpacked = unpack(files, options.limits ?? DEFAULT_LIMITS);
    ignored = unpacked.ignored;
    const discovery = discoverDirectory(unpacked.members, options.choices);
    ignored = [...ignored, ...discovery.ignored];
    const directory = parseDirectory(discoveryTexts(discovery));
    const { id } = discovery.release;
    const pack = generatePack(directory, discovery.release);
    const names = new Map(directory.messages.map((m) => [`${m.type}_${id}`, m]));
    const entry = (messageType: string): MessageEntry => {
      const message = names.get(messageType);
      return { messageType, type: message?.type ?? '', name: message?.name ?? '' };
    };
    return {
      read: {
        kind: 'ok',
        release: id,
        label: releaseMetadata(discovery.release).label,
        messages: pack.messages.map(entry),
        skipped: pack.skipped.map((s) => ({ ...entry(s.message), segments: s.segments })),
        ignored,
        service: discovery.service,
        checksums: await checksums(unpacked.hashable, id),
      },
      session: new DirectorySession(id, pack),
    };
  } catch (error) {
    return { read: toResult(error, ignored) };
  }
}

const isMemberRole = (role: unknown): role is MemberRole =>
  (MEMBER_ROLES as readonly unknown[]).includes(role);

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

function toCandidates(value: unknown): Candidate[] {
  if (!Array.isArray(value)) return [];
  return value.map((c: Record<string, unknown>) => ({
    name: String(c.name),
    source: String(c.source),
    release: String(c.release),
  }));
}

/** Discovery's typed refusals (WP-920 deliverable 2) and the reader's own, as a result. */
function toResult(error: unknown, ignored: IgnoredEntry[]): DirectoryRead {
  if (!(error instanceof SpurError)) {
    return {
      kind: 'refused',
      reason: 'parse-failed',
      message: 'the directory files could not be read',
    };
  }
  const own = refusalReason(error);
  if (own !== undefined) return { kind: 'refused', reason: own, message: error.message };
  const details = error.details ?? {};
  const { reason, role } = details;
  const message = error.message;
  if (reason === 'missing') {
    const release = typeof details.release === 'string' ? details.release : undefined;
    const hint = typeof details.hint === 'string' ? details.hint : undefined;
    return {
      kind: 'needs-files',
      ...(release === undefined ? {} : { release }),
      roles: strings(details.roles),
      missing: String(details.missing),
      archives: strings(details.archives),
      ...(hint === undefined ? {} : { hint }),
      message,
      ignored,
    };
  }
  if (reason === 'ambiguous' && (role === 'release' || isMemberRole(role))) {
    return {
      kind: 'choose',
      choice: role,
      candidates: toCandidates(details.candidates),
      message,
      ignored,
    };
  }
  const refused = (r: RefusalReason): DirectoryRead => ({ kind: 'refused', reason: r, message });
  // Two different message files or code lists of one name: no choice of discovery settles it.
  if (reason === 'ambiguous') return refused('duplicate-name');
  if (reason === 'release-mismatch' || reason === 'version-mismatch')
    return refused('release-mismatch');
  if (reason === 'choice-not-found') return refused('choice-not-found');
  if (reason === 'all-skipped') return refused('all-skipped');
  return refused('parse-failed');
}
