// Directory members in, grammars out. A member is one directory file as UNECE ships it inside
// the release's archives (`EDSD.01B`, `ZZORDR_D.01B`, `UNCL.01B`): code page 437 bytes, or
// text already decoded. Unpacking the archives is the caller's job (the importer reads ZIPs in
// Node; the console will in the browser, WP-917). Discovery decides the release and which
// member fills which role (WP-920). No I/O here (WP-915, REQ-CON-002).
import {
  type DirectoryMember,
  type DirectoryMembers,
  type Discovery,
  type DiscoveryChoices,
  discoverDirectory,
  discoveryTexts,
} from './discover.ts';
import { type GeneratedPack, generatePack, parseDirectory } from './generate.ts';

export interface DirectoryPack extends GeneratedPack {
  discovery: Discovery;
}

/**
 * Discovers the release and the members, parses them and generates the grammars, code lists,
 * manifest data and `skipped`.
 */
export function generateDirectory(
  members: DirectoryMembers | Iterable<DirectoryMember>,
  choices: DiscoveryChoices = {},
): DirectoryPack {
  const discovery = discoverDirectory(members, choices);
  return {
    ...generatePack(parseDirectory(discoveryTexts(discovery)), discovery.release),
    discovery,
  };
}
