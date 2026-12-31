// Source files of one directory release: where they come from, how they are checked, and how
// the directory texts are found inside them. The D.96A directory is a set of PKZIP archives
// (TRMD.ZIP holds one file per message, TRSD.ZIP the segments, and so on) plus a few plain
// files; `--source <dir>` points at a folder holding those files as UNECE publishes them. Later
// releases such as D.01B name the batch directory files ED.. instead of TR.. (`layout`).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SpurError } from '@spur/domain';
import { decodeCp437 } from './text.ts';
import { readZip } from './zip.ts';

/**
 * Names of the directory files inside a release's archives, without the `.<release>` suffix,
 * and how the manifest describes the service segments' source.
 */
export interface DirectoryLayout {
  /** Segment directory, e.g. `TRSD` (D.96A) or `EDSD` (D.01B). */
  segments: string;
  composites: string;
  elements: string;
  /** Code lists: `<codes>.<release>` or `<codes>-<n>.<release>`. */
  codes: string;
  /** Service code list, full member name, e.g. `UNSL.96A`. */
  serviceCodes: string;
  /** Syntax rules holding UNH, UNT and UNS (ISO 9735 annex B), full member name. */
  syntaxRules: string;
  /** Manifest text naming where UNH, UNT and UNS come from. */
  serviceSegments: string;
}

export interface ReleaseConfig {
  /** Release id used in paths and message types, e.g. `D96A`. */
  id: string;
  label: string;
  /** Directory version and release, as in UNH S009 (`D`, `96A`). */
  version: string;
  release: string;
  /** UNECE page for the release. */
  page: string;
  /**
   * Archives the fetch script downloads; each unpacks to the source files. `members` limits
   * what an archive may supply (D01B takes only PART4_D.ZIP and UNSL.ZIP from d96a.zip, whose
   * own UNCL.ZIP must not replace the D.01B one).
   */
  downloads: { url: string; name: string; members?: string[] }[];
  /** Top-level source files the import reads. */
  required: string[];
  /** Other files UNECE ships with the release; checked when present, never needed. */
  optional: string[];
  layout: DirectoryLayout;
  /**
   * SHA-256 of each source file of the published release (Q-1095). A first import checks a
   * download against these; the generated pack's own manifest takes over once it exists.
   */
  sources?: ExpectedSource[];
  /**
   * SHA-256 of the manifest.json the importer generates from those sources. The manifest lists
   * every generated file's checksum, so a match proves a byte-identical pack (Q-1095).
   */
  manifestSha256?: string;
  /**
   * Segments that neither the segment directory nor the syntax rules define and that the
   * release's messages may use (D.01B: the syntax version 4 group segments UGH and UGT). A
   * message using one is left out of the pack and listed in the manifest's `skipped`.
   */
  undefinedSegments?: string[];
}

export const RELEASES: Record<string, ReleaseConfig> = {
  D96A: {
    id: 'D96A',
    label: 'UN/EDIFACT D.96A directory',
    version: 'D',
    release: '96A',
    // SPEC-Q-211: the page and archive URLs are UNECE's published layout, not yet confirmed by
    // a successful automated download (unece.org challenges automated clients).
    page: 'https://service.unece.org/trade/untdid/d96a/',
    downloads: [{ url: 'https://service.unece.org/trade/untdid/d96a/d96a.zip', name: 'd96a.zip' }],
    required: [
      'PART4_D.ZIP',
      'TRCD.ZIP',
      'TRED.ZIP',
      'TRMD.ZIP',
      'TRSD.ZIP',
      'UNCL.ZIP',
      'UNSL.ZIP',
    ],
    optional: [
      'AUDIT-D.96A',
      'CONTENTD.96A',
      'D100_D.96A',
      'PART2_D.ZIP',
      'PART3_D.ZIP',
      'README.TXT',
    ],
    layout: {
      segments: 'TRSD',
      composites: 'TRCD',
      elements: 'TRED',
      codes: 'UNCL',
      serviceCodes: 'UNSL.96A',
      syntaxRules: 'D422_D.96A',
      serviceSegments:
        'UNH, UNT and UNS from PART4_D.ZIP D422 (ISO 9735 annex B); syntax version 3 per Amendment 1 (D4232A)',
    },
    // Taken from the manifest of the pack that was committed until Q-1095 (WP-111, PR #80).
    sources: [
      {
        name: 'AUDIT-D.96A',
        sha256: 'd8c2d5d0afd8406e3557c9a9c5c5f51aa755d94367e55c14851ea03cfc84eea8',
        required: false,
      },
      {
        name: 'CONTENTD.96A',
        sha256: '7ef1cf07ba8735780d9e601ae6dc1d382ce31fff24e420a3db1cff6a1dde4d39',
        required: false,
      },
      {
        name: 'D100_D.96A',
        sha256: 'af2d9c6735ef8ff7f653a22ff09fdad60e6c9ef300645f8ca1db341e7ef6e383',
        required: false,
      },
      {
        name: 'PART2_D.ZIP',
        sha256: '87e065590bc16c4a8f0b2572f60d10616954d802bd850cc6c4f08173db8d02d8',
        required: false,
      },
      {
        name: 'PART3_D.ZIP',
        sha256: '07a2e5e133907e9401e8a8e9e0f379f37ceecc6d4d15d57cd9a1457564f1662f',
        required: false,
      },
      {
        name: 'PART4_D.ZIP',
        sha256: '2cf7d135f2c19d5c6b09cf0c061d3c1edad6069f3bc5dbf70141f9552fc6db71',
        required: true,
      },
      {
        name: 'README.TXT',
        sha256: '77ada609c90eb288883cae6f990b80c88fdb9aff791e14422db47f5405e1e91c',
        required: false,
      },
      {
        name: 'TRCD.ZIP',
        sha256: 'e28ef5a68a990a6c904d01f3524c871c800b1707f41bc03e088c451344fa21fd',
        required: true,
      },
      {
        name: 'TRED.ZIP',
        sha256: '68c86ea6c289429fe180dbac41fa1fbdbfa314eae42b1e51fd786bf971ad3b2e',
        required: true,
      },
      {
        name: 'TRMD.ZIP',
        sha256: '9db62a5debd3ca3b9b5e8f86e711767b1ef3dbdfbd0cf117d46013ea87291339',
        required: true,
      },
      {
        name: 'TRSD.ZIP',
        sha256: '75ad28bfb8a10491024d1d349c67708b10bbfac52af4be2e7331df63ec3d1df7',
        required: true,
      },
      {
        name: 'UNCL.ZIP',
        sha256: 'e8d5c7905a1ee6c3e07ab9c55ca5f07f61c9ff35ee419b751b6d29bf7499c4d9',
        required: true,
      },
      {
        name: 'UNSL.ZIP',
        sha256: '98a16775b87896bf2a5f0e23aaf7b8716ab1c840134375b446f3f391bdb30dd4',
        required: true,
      },
    ],
    manifestSha256: 'cfe8f168f61fed9cdd98bef767578cead15f1162eb8ee88dd7d4716c4b40b763',
  },
  // Q-969: D.01B, generated locally from the operator's own download and never committed
  // (Q-1095). Q-1117 (checked against a real D.01B download): the batch directory files are
  // EDMD, EDSD, EDCD and EDED, with UNCL for the code lists. D.01B ships its syntax rules (D422)
  // only as PDF and has no service code list, so UNH, UNT and UNS and the service codes come
  // from the D.96A download's PART4_D.ZIP and UNSL.ZIP (the same syntax version 3 service
  // segments as the D96A pack): put those two files next to the D.01B files. The interactive
  // directory (IDMD, IDSD, IDCD) is not read.
  D01B: {
    id: 'D01B',
    label: 'UN/EDIFACT D.01B directory',
    version: 'D',
    release: '01B',
    page: 'https://service.unece.org/trade/untdid/d01b/',
    // SPEC-Q-211: the archive URLs follow UNECE's published layout; fetch-import takes
    // PART4_D.ZIP and UNSL.ZIP from the D.96A archive.
    downloads: [
      { url: 'https://service.unece.org/trade/untdid/d01b/d01b.zip', name: 'd01b.zip' },
      {
        url: 'https://service.unece.org/trade/untdid/d96a/d96a.zip',
        name: 'd96a.zip',
        members: ['PART4_D.ZIP', 'UNSL.ZIP'],
      },
    ],
    required: [
      'EDCD.ZIP',
      'EDED.ZIP',
      'EDMD.ZIP',
      'EDSD.ZIP',
      'PART4_D.ZIP',
      'UNCL.ZIP',
      'UNSL.ZIP',
    ],
    optional: [
      'AUDIT01B.TXT',
      'CONTENT.TXT',
      'D100.TXT',
      'LICENAGR.TXT',
      'PART2.ZIP',
      'PART3.ZIP',
      'PART4.ZIP',
    ],
    layout: {
      segments: 'EDSD',
      composites: 'EDCD',
      elements: 'EDED',
      codes: 'UNCL',
      serviceCodes: 'UNSL.96A',
      syntaxRules: 'D422_D.96A',
      serviceSegments:
        'UNH, UNT and UNS from the D.96A PART4_D.ZIP D422 (ISO 9735 annex B); syntax version 3',
    },
    undefinedSegments: ['UGH', 'UGT'],
    // Checksums of the published D.01B files (Q-1117) and of the D.96A PART4_D.ZIP and UNSL.ZIP.
    sources: [
      {
        name: 'AUDIT01B.TXT',
        sha256: '1b275357e606f2c89e0d1aeb20216db185c665676d02235384f23ed1cf5e8d53',
        required: false,
      },
      {
        name: 'CONTENT.TXT',
        sha256: 'd33fde65eb05e2324ce624923b1ee5c13ccdd479e72c43c8654399db5ecc1692',
        required: false,
      },
      {
        name: 'D100.TXT',
        sha256: '9135b60e8225793bc94816aceb21678bf2f3ace160ef005c94f35d6e71a0bd77',
        required: false,
      },
      {
        name: 'EDCD.ZIP',
        sha256: '284a41e734e7f9f119f791bd3a453234960a41abaadd2cf84b033c941b4ad0fe',
        required: true,
      },
      {
        name: 'EDED.ZIP',
        sha256: '38488448ac6f7efb582b8dab008ffaee57754e4be62c7585c3b5f8e20a9bf24a',
        required: true,
      },
      {
        name: 'EDMD.ZIP',
        sha256: '1802abe9d3137b046a3300dfa00e7937a9c7ee181e6bdc52180b13ded20fe3fa',
        required: true,
      },
      {
        name: 'EDSD.ZIP',
        sha256: '03de27f3966f70fb4c8c864e824716d4b60a9f471095449a21bd239f2c9cec8a',
        required: true,
      },
      {
        name: 'LICENAGR.TXT',
        sha256: 'd8c6cef489f0598220ebd9741cabb71ed8057483bc04de988121b30b26b3bac6',
        required: false,
      },
      {
        name: 'PART2.ZIP',
        sha256: '24c47312737b351eb8f46ce8c9b0b499430a21be2aa2c6522d76f6dfcf70d5a6',
        required: false,
      },
      {
        name: 'PART3.ZIP',
        sha256: '27d7eb5512a2050cbf9b4325b2ee5134534108eea94cc068c4d16664c8eb7fc2',
        required: false,
      },
      {
        name: 'PART4.ZIP',
        sha256: 'd812994e8b9709c885044088a03e4333790793d6739982532927705896027cab',
        required: false,
      },
      {
        name: 'PART4_D.ZIP',
        sha256: '2cf7d135f2c19d5c6b09cf0c061d3c1edad6069f3bc5dbf70141f9552fc6db71',
        required: true,
      },
      {
        name: 'UNCL.ZIP',
        sha256: '29d69103188395b7042ea6a7e0b25107ece7ce7c3add8c080c8b91d94fcfc54a',
        required: true,
      },
      {
        name: 'UNSL.ZIP',
        sha256: '98a16775b87896bf2a5f0e23aaf7b8716ab1c840134375b446f3f391bdb30dd4',
        required: true,
      },
    ],
  },
};

export function releaseConfig(id: string): ReleaseConfig {
  const config = RELEASES[id.toUpperCase()];
  if (config === undefined) {
    throw new SpurError(
      'CONFIG_INVALID',
      `unknown release "${id}"; known: ${Object.keys(RELEASES).join(', ')}`,
    );
  }
  return config;
}

export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

export interface SourceFile {
  name: string;
  sha256: string;
  bytes: Uint8Array;
}

/** Reads the release's source files from `dir` (names matched without regard to case). */
export function readSourceFiles(dir: string, config: ReleaseConfig): SourceFile[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => statSync(join(dir, n)).isFile());
  } catch (cause) {
    throw new SpurError('NOT_FOUND', `source folder ${dir} cannot be read`, { cause });
  }
  const byUpper = new Map(names.map((n) => [n.toUpperCase(), n]));
  const files: SourceFile[] = [];
  const missing: string[] = [];
  for (const wanted of [...config.required, ...config.optional]) {
    const actual = byUpper.get(wanted.toUpperCase());
    if (actual === undefined) {
      if (config.required.includes(wanted)) missing.push(wanted);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(join(dir, actual)));
    files.push({ name: wanted, sha256: sha256(bytes), bytes });
  }
  if (missing.length > 0) {
    throw new SpurError('NOT_FOUND', `source folder ${dir} lacks ${missing.join(', ')}`, {
      details: { missing },
    });
  }
  return files;
}

export interface ExpectedSource {
  name: string;
  sha256: string;
  required: boolean;
}

/** Fails when a present file's SHA-256 differs from the manifest or a required one is absent. */
export function verifySources(
  files: readonly SourceFile[],
  expected: readonly ExpectedSource[],
): void {
  const problems: string[] = [];
  for (const want of expected) {
    const file = files.find((f) => f.name === want.name);
    if (file === undefined) {
      if (want.required) problems.push(`${want.name} is missing`);
    } else if (file.sha256 !== want.sha256) {
      problems.push(`${want.name} has SHA-256 ${file.sha256}, the manifest expects ${want.sha256}`);
    }
  }
  for (const file of files) {
    if (!expected.some((e) => e.name === file.name))
      problems.push(`${file.name} is not in the manifest`);
  }
  if (problems.length > 0) {
    throw new SpurError(
      'CONFLICT',
      `source files do not match the manifest: ${problems.join('; ')}`,
      {
        details: { problems },
      },
    );
  }
}

/** The directory texts the parsers read, decoded, with the member each came from. */
export interface DirectoryTexts {
  messages: Map<string, string>;
  segments: string;
  composites: string;
  elements: string;
  codes: string[];
  serviceCodes: string;
  syntaxRules: string;
}

/** Unpacks the archives and picks the directory files by their UNECE names. */
export function directoryTexts(
  files: readonly SourceFile[],
  config: ReleaseConfig,
): DirectoryTexts {
  const members = new Map<string, Uint8Array>();
  for (const file of files) {
    if (file.name.toUpperCase().endsWith('.ZIP')) {
      for (const entry of readZip(file.bytes, file.name)) {
        members.set(entry.name.split('/').pop()?.toUpperCase() ?? entry.name, entry.data);
      }
    } else {
      members.set(file.name.toUpperCase(), file.bytes);
    }
  }
  const suffix = `.${config.release}`;
  const { layout } = config;
  const take = (name: string): string => {
    const bytes = members.get(name);
    if (bytes === undefined) throw new SpurError('NOT_FOUND', `the directory has no ${name}`);
    return decodeCp437(bytes);
  };
  const message = new RegExp(`^([A-Z]{6})_${config.version}\\.${config.release}$`);
  const codeFile = new RegExp(`^${layout.codes}(?:-\\d+)?\\.${config.release}$`);
  const messages = new Map<string, string>();
  const codes: string[] = [];
  for (const name of [...members.keys()].sort()) {
    const type = message.exec(name)?.[1];
    if (type !== undefined) messages.set(type, take(name));
    if (codeFile.test(name)) codes.push(take(name));
  }
  if (messages.size === 0) throw new SpurError('NOT_FOUND', 'the directory has no message files');
  if (codes.length === 0)
    throw new SpurError('NOT_FOUND', `the directory has no ${layout.codes}${suffix}`);
  return {
    messages,
    segments: take(`${layout.segments}${suffix}`),
    composites: take(`${layout.composites}${suffix}`),
    elements: take(`${layout.elements}${suffix}`),
    codes,
    serviceCodes: take(layout.serviceCodes),
    syntaxRules: take(layout.syntaxRules),
  };
}
