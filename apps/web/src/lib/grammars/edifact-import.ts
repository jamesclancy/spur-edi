// The "New grammar" dialog's UN/EDIFACT directory import (WP-918, REQ-GRM-021): the draft that one
// message of a directory read in the browser becomes, and the texts the dialog shows for the
// reader's results. Reading, discovery and generation are WP-917's and WP-920's; this module only
// turns their results into a `saveGrammarDraft` input and the code lists WP-916 saves. The
// directory content is the user's and stays in the importing tenant (Q-1095).

import { SpurError } from '@spur/domain';
import type { DiscoveryChoices, MemberRole, ServiceOrigin } from '@spur/edifact-directory';
import type { GeneratedCodeList } from '@spur/grammar';
import { z } from 'zod';
import type { IgnoredEntry } from './edifact/archive';
import type { BuiltMessage, Candidate, ChecksumReport, MessageEntry } from './edifact/read';

/** One message of a directory, ready to save: the grammar body and the code lists it names. */
export interface EdifactDraft {
  messageType: string;
  body: Record<string, unknown>;
  codeLists: GeneratedCodeList[];
}

const Body = z.looseObject({ grammar: z.number(), messageType: z.string().min(1) });
const CodeList = z.object({
  code: z.string().min(1),
  name: z.string(),
  columns: z.array(z.string()),
  entries: z.record(z.string(), z.object({ meaning: z.string() })),
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * The draft of a message the worker built. Its files come over the worker boundary, so they are
 * checked here before anything is saved.
 */
export function draftFromBuilt(built: BuiltMessage): EdifactDraft {
  const body = Body.safeParse(parseJson(built.grammar));
  if (!body.success) {
    throw new SpurError(
      'CONFIG_INVALID',
      `the generated ${built.messageType} grammar is not valid`,
    );
  }
  const codeLists = Object.entries(built.codeLists).map(([path, text]) => {
    const list = CodeList.safeParse(parseJson(text));
    if (!list.success) throw new SpurError('CONFIG_INVALID', `the code list ${path} is not valid`);
    return list.data;
  });
  if (body.data.messageType !== built.messageType) {
    throw new SpurError(
      'CONFIG_INVALID',
      `the generated grammar is ${body.data.messageType}, not the chosen ${built.messageType}`,
    );
  }
  return { messageType: built.messageType, body: body.data, codeLists };
}

/** Messages whose type, grammar name or title hold every word of `query`, case ignored. */
export function searchMessages<T extends MessageEntry>(entries: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...entries];
  return entries.filter((e) => {
    const text = `${e.messageType} ${e.name}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The checksum report as a notice, or null when there is nothing to say. Never a refusal. */
export function checksumNotice(report: ChecksumReport): string | null {
  if (!report.known) {
    return 'Spur knows no published checksums for this release, so the files were not compared.';
  }
  const differ = report.files.filter((f) => f.status === 'differs').map((f) => f.name);
  if (differ.length === 0) return null;
  return `${differ.join(', ')} differ from the published checksums. The directory can still be imported; check that the files are the ones you meant.`;
}

const IGNORED: Record<IgnoredEntry['reason'], string> = {
  program: 'a program, not opened',
  interactive: 'an interactive directory file, not read',
  'other-release': 'a file of another release, not used',
  'unsafe-name': 'an unsafe name, not read',
};

/** One ignored entry, as the dialog lists it. */
export const ignoredLabel = (entry: IgnoredEntry): string =>
  `${entry.source}: ${IGNORED[entry.reason]}`;

/** Where borrowed service files came from (WP-920), or null when both are the release's own. */
export function serviceNotice(service: {
  syntaxRules: ServiceOrigin;
  serviceCodes: ServiceOrigin;
}): string | null {
  const parts: string[] = [];
  const from = (what: string, o: ServiceOrigin) => `${what} come from ${o.source} (${o.release})`;
  if (!service.syntaxRules.own) parts.push(from('Syntax rules', service.syntaxRules));
  if (!service.serviceCodes.own) parts.push(from('Service codes', service.serviceCodes));
  return parts.length === 0 ? null : `${parts.join('. ')}.`;
}

/** The choices to read again with, after the user picked `candidate` for `choice`. */
export function choicesAfter(
  previous: DiscoveryChoices | undefined,
  choice: 'release' | MemberRole,
  candidate: Candidate,
): DiscoveryChoices {
  if (choice === 'release') return { ...previous, release: candidate.release };
  return { ...previous, members: { ...previous?.members, [choice]: candidate.source } };
}

/** A grammar of the grammar list, as far as the duplicate check needs it. */
export interface ListedGrammar {
  id: string;
  editype: string;
  messageType: string;
  version: number;
  shared: boolean;
  archivedAt?: string | null;
}

/**
 * The tenant's own active EDIFACT grammar of `messageType` at its highest version, if any. A
 * shared pack of that name does not count: the import saves the tenant's own grammar beside it
 * (Q-1095). An archived grammar does not count either.
 */
// SPEC-Q-1208 (answered): any version of an active tenant grammar of the message type is the
// duplicate; shared packs and archived grammars are not.
export function existingGrammar<T extends ListedGrammar>(
  list: readonly T[],
  messageType: string,
): T | undefined {
  const own = list.filter(
    (g) =>
      g.editype === 'EDIFACT' && !g.shared && g.archivedAt == null && g.messageType === messageType,
  );
  return own.reduce<T | undefined>(
    (a, g) => (a === undefined || g.version > a.version ? g : a),
    undefined,
  );
}

const ROLE_LABEL: Record<string, string> = {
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

/** A discovery role in words; an unknown role is shown as it is. */
export const roleLabel = (role: string): string => ROLE_LABEL[role] ?? role;
