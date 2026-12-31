import { generateDirectory } from '@spur/edifact-directory';
import { describe, expect, it } from 'vitest';
import { buildPack, MANIFEST, manifestSchema, type SourceFile, sha256 } from '../src/index.ts';
import {
  encodeCp437,
  FIXTURE_ARCHIVES,
  type FixtureRelease,
  fixtureConfig,
  fixtureSourceBytes,
  fixtureText,
} from './helpers.ts';

// WP-915: the importer is a thin wrapper over @spur/edifact-directory. Given the same directory
// members, the shared package and the CLI path (archives, checksums, manifest) give the same
// grammars and code lists. Invented fixture texts only (Q-1095).
const sourcesOf = (release: FixtureRelease): SourceFile[] =>
  [...fixtureSourceBytes(undefined, release)].map(([name, bytes]) => ({
    name,
    bytes,
    sha256: sha256(bytes),
  }));

const membersOf = (release: FixtureRelease): Map<string, Uint8Array> =>
  new Map(
    Object.values(FIXTURE_ARCHIVES[release])
      .flat()
      .map((m) => [m, encodeCp437(fixtureText(m, release))]),
  );

describe('WP-915 the importer wraps the shared directory parser', () => {
  for (const release of ['D01B', 'D96A'] as const) {
    it(`WP-915 AC3 REQ-GRM-011 ${release} members give the same grammars as the CLI path`, () => {
      const config = fixtureConfig(release);
      const cli = buildPack(sourcesOf(release), config);
      const shared = generateDirectory(membersOf(release), config);
      expect([...shared.files]).toEqual([...cli].filter(([path]) => path !== MANIFEST));
      const manifest = manifestSchema.parse(JSON.parse(cli.get(MANIFEST) as string));
      expect(manifest.messages).toEqual(shared.messages);
      expect(manifest.codeLists).toEqual(shared.codeLists);
      expect(manifest.cut).toEqual(shared.cut);
      expect(manifest.skipped ?? []).toEqual(shared.skipped);
    });
  }
});
