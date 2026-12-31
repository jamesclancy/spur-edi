// Known UN/EDIFACT directory releases: optional metadata only (WP-920). Discovery
// (discover.ts) decides which members fill which role and works out the release from the
// files themselves; nothing here selects a file. What is left per known release is its label,
// UNECE page, download URLs, the published checksums (Q-1095) and the pack fingerprint, plus
// the manifest sentence for its own service segments and a hint for missing service files.
// A release no table knows gets a generated label and page. Data only, no I/O (WP-915).
import { SpurError } from '@spur/domain';

/** A directory release: id as in paths and message types (`D96A`), version and release. */
export interface ReleaseId {
  id: string;
  /** Directory version and release, as in UNH S009 (`D`, `96A`). */
  version: string;
  release: string;
}

export interface ExpectedSource {
  name: string;
  sha256: string;
  required: boolean;
}

export interface ReleaseDownload {
  url: string;
  name: string;
  /**
   * Limits what the archive may supply (D01B takes only PART4_D.ZIP and UNSL.ZIP from d96a.zip,
   * whose own UNCL.ZIP must not replace the D.01B one).
   */
  members?: string[];
}

/** What Spur knows about a published release; every field is optional advice. */
export interface KnownRelease {
  label: string;
  /** UNECE page for the release. */
  page: string;
  /** Archives `fetch-import` downloads. */
  downloads: ReleaseDownload[];
  /**
   * SHA-256 of each source file of the published release (Q-1095). `fetch-import` refuses a
   * download that differs; `import` and the browser only report it (compareChecksums).
   */
  sources?: ExpectedSource[];
  /**
   * SHA-256 of the manifest.json the importer generates from those sources. The manifest lists
   * every generated file's checksum, so a match proves a byte-identical pack (Q-1095).
   */
  manifestSha256?: string;
  /**
   * Manifest sentence for the service segments when the syntax rules and the service code list
   * are the release's own (Q-1144); otherwise the sentence is generated from what was found.
   */
  serviceSegments?: string;
  /** Advice added to the refusal when the syntax rules or service code list are missing. */
  serviceHint?: string;
}

/** A release with its metadata: the known entry, or one generated from the id. */
export interface ReleaseMetadata extends ReleaseId, KnownRelease {
  known: boolean;
}

export const RELEASES: Readonly<Record<string, KnownRelease>> = {
  D96A: {
    label: 'UN/EDIFACT D.96A directory',
    // SPEC-Q-211: the page and archive URLs are UNECE's published layout, not yet confirmed by
    // a successful automated download (unece.org challenges automated clients).
    page: 'https://service.unece.org/trade/untdid/d96a/',
    downloads: [{ url: 'https://service.unece.org/trade/untdid/d96a/d96a.zip', name: 'd96a.zip' }],
    serviceSegments:
      'UNH, UNT and UNS from PART4_D.ZIP D422 (ISO 9735 annex B); syntax version 3 per Amendment 1 (D4232A)',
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
  // segments as the D96A pack): the operator puts those two files next to the D.01B files, and
  // discovery takes them like any other member (WP-920). The hint is advice only. The
  // interactive directory (IDMD, IDSD, IDCD) is not read.
  D01B: {
    label: 'UN/EDIFACT D.01B directory',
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
    serviceHint: "D.01B: add D.96A's PART4_D.ZIP and UNSL.ZIP",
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

const RELEASE_ID = /^([A-Z])\.?(\d{2}[A-Z])$/;

/** Reads a release id such as `D96A`, `d.01b` or `D.99Z`. */
export function parseReleaseId(text: string): ReleaseId {
  const match = RELEASE_ID.exec(text.trim().toUpperCase());
  if (match === null) {
    throw new SpurError(
      'CONFIG_INVALID',
      `"${text}" is not a UN/EDIFACT directory release such as D96A or D.01B`,
      { details: { release: text } },
    );
  }
  const [, version, release] = match as unknown as [string, string, string];
  return { id: `${version}${release}`, version, release };
}

/**
 * The release's metadata. A known release keeps its table entry; any other gets a label and
 * page generated from the id (`UN/EDIFACT D.99Z directory`) and no downloads or checksums.
 */
export function releaseMetadata(release: string | ReleaseId): ReleaseMetadata {
  const id = typeof release === 'string' ? parseReleaseId(release) : release;
  const known = RELEASES[id.id];
  if (known !== undefined) return { ...id, ...known, known: true };
  return {
    ...id,
    label: `UN/EDIFACT ${id.version}.${id.release} directory`,
    page: `https://service.unece.org/trade/untdid/${id.id.toLowerCase()}/`,
    downloads: [],
    known: false,
  };
}

export type ChecksumStatus = 'matches' | 'differs' | 'unknown';

export interface ChecksumResult {
  name: string;
  sha256: string;
  status: ChecksumStatus;
  /** The published checksum, when the file is known. */
  expected?: string;
}

/**
 * Compares the caller's `{ name, sha256 }` pairs (names without regard to case) with the
 * published checksums: matches, differs, or unknown when the file or the release has none. The
 * caller hashes; this package computes no hash (the browser uses Web Crypto, WP-917).
 */
export function compareChecksums(
  files: readonly { name: string; sha256: string }[],
  known: readonly ExpectedSource[] | undefined,
): ChecksumResult[] {
  return files.map((file) => {
    const want = known?.find((k) => k.name.toUpperCase() === file.name.toUpperCase());
    if (want === undefined) return { name: file.name, sha256: file.sha256, status: 'unknown' };
    return {
      name: file.name,
      sha256: file.sha256,
      status: want.sha256 === file.sha256.toLowerCase() ? 'matches' : 'differs',
      expected: want.sha256,
    };
  });
}
