// Downloads a release's directory archive into the git-ignored cache and checks every source
// file against the manifest (Q-031, amended 2026-12-22). unece.org may answer automated
// clients with a challenge page (HTTP 403); the error then explains how to use `--source`.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SpurError } from '@spur/domain';
import type { ExpectedSource, ReleaseMetadata } from '@spur/edifact-directory';
import { readSourceFiles, type SourceFile, verifySources } from './sources.ts';
import { archiveBudget, readZip } from './zip.ts';

export type Fetcher = (url: string) => Promise<Response>;

export interface FetchOptions {
  /** The release to download (`fetch-import --release`), with its download URLs. */
  config: ReleaseMetadata;
  /** Folder the source files land in, e.g. `.cache/D96A`. */
  cacheDir: string;
  /**
   * Checksums from the pack's manifest or the release's published ones; when absent nothing
   * can be trusted, so it fails. They also name the files kept from the archives.
   */
  expected: readonly ExpectedSource[] | undefined;
  fetcher?: Fetcher;
  /** Replaces the release's download URLs (tests use a local server). */
  downloads?: ReleaseMetadata['downloads'];
}

const manualHint = (config: ReleaseMetadata): string =>
  `Download the ${config.label} files by hand from ${config.page} (in a browser), put them ` +
  `in one folder and run: pnpm --filter @spur/edifact-importer run import -- --release ${config.id} ` +
  `--source <folder>`;

export async function fetchSources(options: FetchOptions): Promise<SourceFile[]> {
  const { config, cacheDir } = options;
  const fetcher = options.fetcher ?? ((url: string) => fetch(url));
  if (options.expected === undefined) {
    throw new SpurError(
      'CONFIG_INVALID',
      `no manifest with source checksums for ${config.id}, so a download cannot be verified. ${manualHint(config)}`,
    );
  }
  rmSync(cacheDir, { recursive: true, force: true });
  mkdirSync(cacheDir, { recursive: true });
  try {
    return await download(options, fetcher, options.expected);
  } catch (error) {
    // Leave no partial cache behind: the contract check treats a filled cache as the sources.
    rmSync(cacheDir, { recursive: true, force: true });
    throw error;
  }
}

async function download(
  options: FetchOptions,
  fetcher: Fetcher,
  expected: readonly ExpectedSource[],
): Promise<SourceFile[]> {
  const { config, cacheDir } = options;
  const wanted = new Map(expected.map((e) => [e.name.toUpperCase(), e.name]));
  // One budget for the downloads and the archives inside them: the files returned carry what
  // was spent, so importing them (importPack's `sources`) stays within the same limits.
  const budget = archiveBudget();
  for (const download of options.downloads ?? config.downloads) {
    let response: Response;
    try {
      response = await fetcher(download.url);
    } catch (cause) {
      throw new SpurError(
        'CHANNEL_UNREACHABLE',
        `download of ${download.url} failed. ${manualHint(config)}`,
        {
          cause,
        },
      );
    }
    if (!response.ok) {
      throw new SpurError(
        'CHANNEL_REJECTED',
        `download of ${download.url} failed with HTTP ${response.status}. ${manualHint(config)}`,
        { details: { status: response.status, url: download.url } },
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    let entries: ReturnType<typeof readZip>;
    try {
      entries = readZip(bytes, download.name, budget);
    } catch (cause) {
      throw new SpurError(
        'CHANNEL_REJECTED',
        `${download.url} did not return a ZIP archive (a challenge page?). ${manualHint(config)}`,
        { cause },
      );
    }
    const allowed = download.members?.map((m) => m.toUpperCase());
    for (const entry of entries) {
      const base = (entry.name.split('/').pop() ?? entry.name).toUpperCase();
      if (allowed !== undefined && !allowed.includes(base)) continue;
      const name = wanted.get(base);
      if (name !== undefined) writeFileSync(join(cacheDir, name), entry.data);
    }
  }
  try {
    const files = readSourceFiles(cacheDir, budget);
    verifySources(files, expected);
    return files;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new SpurError('CONFLICT', `refusing the download: ${message}. ${manualHint(config)}`, {
      cause,
    });
  }
}
