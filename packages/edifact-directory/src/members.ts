// Directory members in, directory texts out. A member is one directory file as UNECE ships it
// inside the release's archives (`EDSD.01B`, `ZZORDR_D.01B`, `UNCL.01B`): code page 437 bytes,
// or text already decoded. Unpacking the archives is the caller's job (the importer reads ZIPs
// in Node; the console will in the browser, WP-917). No I/O here (WP-915, REQ-CON-002).
import { SpurError } from '@spur/domain';
import { type GeneratedPack, generatePack, parseDirectory } from './generate.ts';
import type { ReleaseConfig } from './releases.ts';
import { decodeCp437 } from './text.ts';

/** Member name (any case, an archive folder is ignored) to its bytes or decoded text. */
export type DirectoryMembers =
  ReadonlyMap<string, Uint8Array | string> | Readonly<Record<string, Uint8Array | string>>;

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

/**
 * Members the release cannot do without: the segment, composite and element directories, the
 * service code list and the syntax rules. Message files and code lists are found by name.
 */
export function requiredMembers(config: ReleaseConfig): string[] {
  const suffix = `.${config.release}`;
  const { layout } = config;
  return [
    `${layout.segments}${suffix}`,
    `${layout.composites}${suffix}`,
    `${layout.elements}${suffix}`,
    layout.serviceCodes,
    layout.syntaxRules,
  ];
}

const memberKey = (name: string): string => (name.split('/').pop() ?? name).toUpperCase();

/**
 * Picks the directory texts out of the members by their UNECE names. A missing required
 * member throws NOT_FOUND naming the members and the release (`details.missing`, `.release`).
 */
export function readDirectoryMembers(
  input: DirectoryMembers,
  config: ReleaseConfig,
): DirectoryTexts {
  const entries = input instanceof Map ? [...input] : Object.entries(input);
  const members = new Map<string, Uint8Array | string>();
  for (const [name, content] of entries) members.set(memberKey(name), content);
  const missing = requiredMembers(config).filter((name) => !members.has(name));
  if (missing.length > 0) {
    throw new SpurError('NOT_FOUND', `the ${config.id} directory has no ${missing.join(', ')}`, {
      details: { release: config.id, missing },
    });
  }
  const take = (name: string): string => {
    const content = members.get(name) as Uint8Array | string;
    return typeof content === 'string' ? content : decodeCp437(content);
  };
  const { layout } = config;
  const message = new RegExp(`^([A-Z]{6})_${config.version}\\.${config.release}$`);
  const codeFile = new RegExp(`^${layout.codes}(?:-\\d+)?\\.${config.release}$`);
  const messages = new Map<string, string>();
  const codes: string[] = [];
  for (const name of [...members.keys()].sort()) {
    const type = message.exec(name)?.[1];
    if (type !== undefined) messages.set(type, take(name));
    if (codeFile.test(name)) codes.push(take(name));
  }
  if (messages.size === 0) {
    throw new SpurError('NOT_FOUND', `the ${config.id} directory has no message files`, {
      details: { release: config.id, missing: ['message files'] },
    });
  }
  if (codes.length === 0) {
    const name = `${layout.codes}.${config.release}`;
    throw new SpurError('NOT_FOUND', `the ${config.id} directory has no ${name}`, {
      details: { release: config.id, missing: [name] },
    });
  }
  const [segments, composites, elements, serviceCodes, syntaxRules] = requiredMembers(config).map(
    take,
  ) as [string, string, string, string, string];
  return { messages, segments, composites, elements, codes, serviceCodes, syntaxRules };
}

/** Parses the members and generates the grammars, code lists, manifest data and `skipped`. */
export const generateDirectory = (
  members: DirectoryMembers,
  config: ReleaseConfig,
): GeneratedPack => generatePack(parseDirectory(readDirectoryMembers(members, config)), config);
