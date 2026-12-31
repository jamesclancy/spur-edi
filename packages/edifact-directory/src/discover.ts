// Discovery: which directory member fills which role, and which release the directory is,
// worked out from the members' own names and the message files' identification blocks (WP-920).
// No release table decides anything here: roles are matched by pattern, the release comes from
// the message files, and a role with no candidate or several is refused with a typed error that
// says what was found and what is missing. Nothing is chosen silently. The caller unpacks the
// archives (Node in the importer, the browser in WP-917) and passes every member with a
// `source` label saying where it sat; discovery does no I/O.
import { type ErrorCode, SpurError } from '@spur/domain';
import { messageIdentification } from './message.ts';
import { parseReleaseId, type ReleaseId, releaseMetadata } from './releases.ts';
import { decodeCp437 } from './text.ts';

/** One directory member: a file as it sat inside the release's archives. */
export interface DirectoryMember {
  /** Member name, any case; an archive path is kept and only its last segment is matched. */
  name: string;
  /** Code page 437 bytes, or text already decoded. */
  content: Uint8Array | string;
  /** Where it came from, e.g. `d01b.zip > EDSD.ZIP > EDSD.01B`; defaults to the name. */
  source?: string;
}

/** Member name (any case, an archive folder is ignored) to its bytes or decoded text. */
export type DirectoryMembers =
  ReadonlyMap<string, Uint8Array | string> | Readonly<Record<string, Uint8Array | string>>;

/** Roles one member fills. SPEC-Q-1148: the message directory index is optional. */
export const MEMBER_ROLES = [
  'segments',
  'composites',
  'elements',
  'messageDirectory',
  'syntaxRules',
  'serviceCodes',
] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export type DirectoryRole = MemberRole | 'messages' | 'codes' | 'release';

/** The directory texts the parsers read, decoded. */
export interface DirectoryTexts {
  messages: Map<string, string>;
  segments: string;
  composites: string;
  elements: string;
  codes: string[];
  serviceCodes: string;
  syntaxRules: string;
}

export interface FoundMember {
  member: DirectoryMember;
  /** Last path segment, upper case, e.g. `EDSD.01B`. */
  name: string;
  source: string;
  /** Directory version from the name, when it carries one (`D` in `D422_D.96A`). */
  version?: string;
  release: string;
}

export interface FoundMessage extends FoundMember {
  /** Message type from the name, e.g. `ORDERS`. */
  type: string;
  text: string;
}

export interface IgnoredMember {
  name: string;
  source: string;
  reason: 'interactive' | 'other-release';
}

/** Where the syntax rules or the service code list came from (Q-1144). */
export interface ServiceOrigin {
  name: string;
  source: string;
  release: string;
  /** True when the member belongs to the detected release. */
  own: boolean;
}

export interface Discovery {
  release: ReleaseId;
  members: Record<Exclude<MemberRole, 'messageDirectory'>, FoundMember> & {
    messageDirectory?: FoundMember;
  };
  messages: FoundMessage[];
  codes: FoundMember[];
  ignored: IgnoredMember[];
  service: { syntaxRules: ServiceOrigin; serviceCodes: ServiceOrigin };
}

/** Explicit choices, used only to settle a refusal the caller showed to the user. */
export interface DiscoveryChoices {
  /** Release id such as `D01B`, when the message files hold more than one release. */
  release?: string;
  /** Member name or source per role, when a role has several candidates. */
  members?: Partial<Record<MemberRole, string>>;
}

const DIRECTORY = /^(?:TR|ED)(SD|CD|ED|MD)\.(\d{2}[A-Z])$/;
const MESSAGE = /^([A-Z]{6})_([A-Z])\.(\d{2}[A-Z])$/;
const CODES = /^UNCL(?:-\d+)?\.(\d{2}[A-Z])$/;
const SYNTAX_RULES = /^D422_([A-Z])\.(\d{2}[A-Z])$/;
const SERVICE_CODES = /^UNSL\.(\d{2}[A-Z])$/;
const INTERACTIVE = /^ID(?:SD|CD|ED|MD)/;
const DIRECTORY_ROLE: Record<string, MemberRole> = {
  SD: 'segments',
  CD: 'composites',
  ED: 'elements',
  MD: 'messageDirectory',
};

const ROLE_LABEL: Record<DirectoryRole, string> = {
  segments: 'segment directory',
  composites: 'composite directory',
  elements: 'element directory',
  messageDirectory: 'message directory',
  syntaxRules: 'syntax rules',
  serviceCodes: 'service code list',
  messages: 'message files',
  codes: 'code lists',
  release: 'release',
};

/** Archives that usually hold a role's member, for the refusal message. */
const ARCHIVES: Partial<Record<DirectoryRole, string[]>> = {
  syntaxRules: ['PART4_D.ZIP', 'PART4.ZIP'],
  serviceCodes: ['UNSL.ZIP'],
};

/** The member names a role accepts, for a release or as a pattern. */
function patternOf(role: DirectoryRole, r?: ReleaseId): string {
  const rel = r?.release ?? '<release>';
  const ver = r?.version ?? '<version>';
  const dir = (kind: string): string => `TR${kind}.${rel} or ED${kind}.${rel}`;
  switch (role) {
    case 'segments':
      return dir('SD');
    case 'composites':
      return dir('CD');
    case 'elements':
      return dir('ED');
    case 'messageDirectory':
      return dir('MD');
    case 'messages':
      return `<TYPE>_${ver}.${rel}`;
    case 'codes':
      return `UNCL.${rel} or UNCL-<n>.${rel}`;
    case 'syntaxRules':
      return 'D422_<version>.<release>';
    case 'serviceCodes':
      return 'UNSL.<release>';
    default:
      return '<version><release>, e.g. D96A';
  }
}

interface Classified {
  role: MemberRole | 'messages' | 'codes';
  version?: string;
  release: string;
  type?: string;
}

const baseName = (name: string): string => (name.split(/[\\/]/).pop() ?? name).trim().toUpperCase();

function classify(name: string): Classified | undefined {
  const dir = DIRECTORY.exec(name);
  if (dir !== null)
    return { role: DIRECTORY_ROLE[dir[1] as string] as MemberRole, release: dir[2] as string };
  const message = MESSAGE.exec(name);
  if (message !== null) {
    return {
      role: 'messages',
      type: message[1] as string,
      version: message[2] as string,
      release: message[3] as string,
    };
  }
  const codes = CODES.exec(name);
  if (codes !== null) return { role: 'codes', release: codes[1] as string };
  const rules = SYNTAX_RULES.exec(name);
  if (rules !== null)
    return { role: 'syntaxRules', version: rules[1] as string, release: rules[2] as string };
  const service = SERVICE_CODES.exec(name);
  if (service !== null) return { role: 'serviceCodes', release: service[1] as string };
  return undefined;
}

/** Whether a name belongs to the interactive directory (IDSD, IDCD, IDED, IDMD...). */
export const isInteractiveName = (name: string): boolean => INTERACTIVE.test(baseName(name));

/**
 * Whether a member could fill a role. Readers use it to decide which archive entries to
 * decompress (archives themselves are the reader's business), so no reader keeps a list.
 */
export function isDirectoryMemberName(name: string): boolean {
  const base = baseName(name);
  return !INTERACTIVE.test(base) && classify(base) !== undefined;
}

/** Whether the member, or an archive or folder on its way, is interactive. */
function isInteractiveMember(member: DirectoryMember): boolean {
  const parts = [...(member.source ?? '').split(' > '), ...member.name.split(/[\\/]/)];
  return parts.some((part) => part.trim() !== '' && INTERACTIVE.test(baseName(part)));
}

export function toDirectoryMembers(
  input: DirectoryMembers | Iterable<DirectoryMember>,
): DirectoryMember[] {
  if (input instanceof Map) return [...input].map(([name, content]) => ({ name, content }));
  if (Symbol.iterator in input) return [...(input as Iterable<DirectoryMember>)];
  return Object.entries(input as Record<string, Uint8Array | string>).map(([name, content]) => ({
    name,
    content,
  }));
}

const textOf = (member: DirectoryMember): string =>
  typeof member.content === 'string' ? member.content : decodeCp437(member.content);

function sameContent(a: Uint8Array | string, b: Uint8Array | string): boolean {
  if (typeof a === 'string' || typeof b === 'string')
    return textOf({ name: '', content: a }) === textOf({ name: '', content: b });
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

interface Candidate extends FoundMember {
  role: Classified['role'];
  type?: string;
}

const describeCandidate = (c: FoundMember) => ({
  name: c.name,
  source: c.source,
  release: c.version === undefined ? c.release : `${c.version}.${c.release}`,
});

const label = (r: ReleaseId): string => `${r.version}.${r.release}`;

type Reason = 'missing' | 'ambiguous' | 'release-mismatch' | 'choice-not-found';

interface Refusal {
  code: ErrorCode;
  role: DirectoryRole;
  reason: Reason;
  candidates: FoundMember[];
  missing: string;
}

/** NOT_FOUND when nothing fits, CONFLICT when too much or the wrong release does. */
const refusal = (
  role: DirectoryRole,
  reason: Reason,
  candidates: FoundMember[],
  missing: string,
): Refusal => ({
  code: reason === 'missing' || reason === 'choice-not-found' ? 'NOT_FOUND' : 'CONFLICT',
  role,
  reason,
  candidates,
  missing,
});

function refuse(refusals: Refusal | readonly Refusal[], release: ReleaseId | undefined): never {
  const all = Array.isArray(refusals) ? (refusals as readonly Refusal[]) : [refusals as Refusal];
  const first = all[0] as Refusal;
  const archives = all.flatMap((r) => (r.reason === 'missing' ? (ARCHIVES[r.role] ?? []) : []));
  const service = all.some((r) => r.role === 'syntaxRules' || r.role === 'serviceCodes');
  const hint =
    service && first.reason === 'missing' && release !== undefined
      ? releaseMetadata(release).serviceHint
      : undefined;
  const where = release === undefined ? 'the directory' : `the ${label(release)} directory`;
  const sentences = all.map((r) => {
    const list = r.candidates.map((c) => `${c.name} (${c.source})`).join(', ');
    const what = ROLE_LABEL[r.role];
    const usual = ARCHIVES[r.role];
    switch (r.reason) {
      case 'missing':
        return `${where} has no ${what}: add a member named ${r.missing}${usual === undefined ? '' : `, usually in ${usual.join(' or ')}`}`;
      case 'release-mismatch':
        return `${where} has no ${what} of its own release; found ${list}, expected ${r.missing}`;
      case 'choice-not-found':
        return `the chosen ${what} ${r.missing} is not among the members`;
      default:
        return `${where} has ${r.candidates.length} candidates for the ${what}: ${list}; choose one (${r.missing})`;
    }
  });
  throw new SpurError(
    first.code,
    [...sentences, ...(hint === undefined ? [] : [hint])].join('. '),
    {
      details: {
        role: first.role,
        roles: all.map((r) => r.role),
        reason: first.reason,
        ...(release === undefined ? {} : { release: release.id }),
        candidates: first.candidates.map(describeCandidate),
        missing: first.missing,
        ...(archives.length === 0 ? {} : { archives }),
        ...(hint === undefined ? {} : { hint }),
      },
    },
  );
}

function matchesChoice(candidate: FoundMember, choice: string): boolean {
  const wanted = choice.trim();
  return candidate.source === wanted || candidate.name === baseName(wanted);
}

const byName = (a: FoundMember, b: FoundMember): number => (a.name < b.name ? -1 : 1);

/**
 * Finds the release and the member for every role. Throws NOT_FOUND for a role with no
 * candidate and CONFLICT for one with several (or with candidates of another release only);
 * `details` names the role, the candidates with their sources, and what is missing.
 */
export function discoverDirectory(
  input: DirectoryMembers | Iterable<DirectoryMember>,
  choices: DiscoveryChoices = {},
): Discovery {
  const ignored: IgnoredMember[] = [];
  const candidates: Candidate[] = [];
  for (const member of toDirectoryMembers(input)) {
    const name = baseName(member.name);
    const source = member.source ?? member.name;
    if (isInteractiveMember(member)) {
      ignored.push({ name, source, reason: 'interactive' });
      continue;
    }
    const found = classify(name);
    // The same name with the same bytes counts once; different bytes are two candidates.
    if (
      found === undefined ||
      candidates.some((c) => c.name === name && sameContent(c.member.content, member.content))
    )
      continue;
    candidates.push({ member, name, source, ...found });
  }

  const release = detectRelease(candidates, choices);
  const ofRelease = (c: Candidate): boolean =>
    c.release === release.release && (c.version === undefined || c.version === release.version);
  const fail = (r: Refusal): never => refuse(r, release);

  /** Message files or code lists of the release: at least one, each name once. */
  const many = (role: 'messages' | 'codes', each: string): Candidate[] => {
    const all = candidates.filter((c) => c.role === role);
    const own = all.filter(ofRelease).sort(byName);
    const pattern = patternOf(role, release);
    if (own.length === 0)
      fail(refusal(role, all.length > 0 ? 'release-mismatch' : 'missing', all, pattern));
    const twin = own.find((c, i) => own.findIndex((o) => o.name === c.name) !== i);
    if (twin !== undefined)
      fail(
        refusal(
          role,
          'ambiguous',
          own.filter((c) => c.name === twin.name),
          each,
        ),
      );
    return own;
  };
  const messages = many('messages', 'one member per message file');
  const codes = many('codes', 'one member per code list file');

  const pick = (role: MemberRole, required: boolean): Candidate | Refusal | undefined => {
    const all = candidates.filter((c) => c.role === role);
    const own = all.filter(ofRelease);
    const service = role === 'syntaxRules' || role === 'serviceCodes';
    // Service members of another release are used only when the release has none (Q-1117).
    let pool = service && own.length === 0 ? all : own;
    const choice = choices.members?.[role];
    if (choice !== undefined) {
      pool = pool.filter((c) => matchesChoice(c, choice));
      if (pool.length === 0) return refusal(role, 'choice-not-found', all, choice);
    }
    if (pool.length === 1) return pool[0];
    if (pool.length > 1) return refusal(role, 'ambiguous', pool, `members.${role}`);
    if (!required) return undefined;
    if (all.length > 0) return refusal(role, 'release-mismatch', all, patternOf(role, release));
    return refusal(role, 'missing', [], service ? patternOf(role) : patternOf(role, release));
  };
  const isRefusal = (x: Candidate | Refusal | undefined): x is Refusal =>
    x !== undefined && 'reason' in x;
  const take = (role: MemberRole, required = true): Candidate | undefined => {
    const result = pick(role, required);
    return isRefusal(result) ? fail(result) : result;
  };

  const segments = take('segments') as Candidate;
  const composites = take('composites') as Candidate;
  const elements = take('elements') as Candidate;
  const index = take('messageDirectory', false);
  const service = [pick('syntaxRules', true), pick('serviceCodes', true)];
  const serviceRefusals = service.filter(isRefusal);
  if (serviceRefusals.length > 0) {
    // Both missing is one refusal naming both roles and their archives.
    const missing = serviceRefusals.filter((r) => r.reason === 'missing');
    refuse(
      missing.length === serviceRefusals.length ? missing : (serviceRefusals[0] as Refusal),
      release,
    );
  }
  const [rules, serviceCodes] = service as [Candidate, Candidate];
  const used = new Set([...codes, segments, composites, elements, rules, serviceCodes, index]);
  for (const c of candidates) {
    if (!used.has(c) && !ofRelease(c))
      ignored.push({ name: c.name, source: c.source, reason: 'other-release' });
  }

  const found = messages.map(({ role: _role, type, ...m }) => ({
    ...m,
    type: type as string,
    text: textOf(m.member),
  }));
  checkMessageVersions(found, release);
  const origin = (c: Candidate): ServiceOrigin => ({
    ...describeCandidate(c),
    own: ofRelease(c),
  });
  const strip = ({ role: _role, type: _type, ...member }: Candidate): FoundMember => member;
  return {
    release,
    members: {
      segments: strip(segments),
      composites: strip(composites),
      elements: strip(elements),
      syntaxRules: strip(rules),
      serviceCodes: strip(serviceCodes),
      ...(index === undefined ? {} : { messageDirectory: strip(index) }),
    },
    messages: found,
    codes: codes.map(strip),
    ignored,
    service: { syntaxRules: origin(rules), serviceCodes: origin(serviceCodes) },
  };
}

/** The release of the message files, or the caller's explicit choice. */
function detectRelease(candidates: readonly Candidate[], choices: DiscoveryChoices): ReleaseId {
  if (choices.release !== undefined) return parseReleaseId(choices.release);
  const messages = candidates.filter((c) => c.role === 'messages');
  const idOf = (m: Candidate): string => `${m.version}${m.release}`;
  const ids = [...new Set(messages.map(idOf))].sort();
  if (ids.length === 1) return parseReleaseId(ids[0] as string);
  if (ids.length === 0)
    refuse(refusal('messages', 'missing', [], patternOf('messages')), undefined);
  // One example message per release keeps the details short.
  const examples = ids.map((id) => messages.find((m) => idOf(m) === id) as Candidate);
  return refuse(refusal('release', 'ambiguous', examples, 'release'), undefined);
}

/** Each message file's own version and release must equal its name's (and the release's). */
function checkMessageVersions(messages: readonly FoundMessage[], release: ReleaseId): void {
  for (const message of messages) {
    const ident = messageIdentification(message.text);
    const version = ident.Version;
    const rel = ident.Release;
    // A file without the block fails in the message parser with its own error.
    if (version === undefined || rel === undefined) continue;
    if (version !== release.version || rel !== release.release) {
      throw new SpurError(
        'CONFLICT',
        `${message.name} says version ${version} release ${rel}, but its name and the directory are ${label(release)}`,
        {
          details: {
            role: 'messages',
            reason: 'version-mismatch',
            file: message.name,
            source: message.source,
            version,
            release: rel,
            expected: { version: release.version, release: release.release },
          },
        },
      );
    }
  }
}

/** The decoded texts of the discovered members, in the order the parsers expect. */
export function discoveryTexts(discovery: Discovery): DirectoryTexts {
  const { members } = discovery;
  return {
    messages: new Map(discovery.messages.map((m) => [m.type, m.text])),
    segments: textOf(members.segments.member),
    composites: textOf(members.composites.member),
    elements: textOf(members.elements.member),
    codes: discovery.codes.map((c) => textOf(c.member)),
    serviceCodes: textOf(members.serviceCodes.member),
    syntaxRules: textOf(members.syntaxRules.member),
  };
}

/** `source` without its last ` > <name>` step: the archive a member sat in. */
function container(origin: ServiceOrigin): string {
  const steps = origin.source.split(' > ');
  const last = steps[steps.length - 1] ?? '';
  if (steps.length > 1 && baseName(last) === origin.name) steps.pop();
  return steps.join(' > ');
}

/**
 * The manifest's `source.serviceSegments` (Q-1144): a known release's own sentence when its
 * syntax rules and service code list are its own members, otherwise a sentence naming each
 * member and where it came from.
 */
export function serviceSegmentsText(discovery: Discovery): string {
  const { syntaxRules, serviceCodes } = discovery.service;
  const known = releaseMetadata(discovery.release).serviceSegments;
  if (known !== undefined && syntaxRules.own && serviceCodes.own) return known;
  const named = (o: ServiceOrigin): string => {
    const from = container(o);
    return from === o.name ? o.name : `${o.name} (${from})`;
  };
  return `UNH, UNT and UNS from ${named(syntaxRules)}; service codes from ${named(serviceCodes)}`;
}
