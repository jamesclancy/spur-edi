import { readFileSync } from 'node:fs';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

/** Hash to document text, merged from every loaded manifest (REQ-API-006). */
export type PersistedDocuments = ReadonlyMap<string, string>;

/**
 * The GraphQL Codegen client preset `persistedDocuments` output (WP-506):
 * `{ "<sha256 hex>": "<document text>" }`.
 */
export const persistedManifestSchema = z.record(
  z.string().regex(/^[0-9a-f]{64}$/, 'A SHA-256 hex hash'),
  z.string().min(1),
);

/** Parses one manifest; CONFIG_INVALID names the source, never a document. */
export function parsePersistedManifest(json: unknown, source: string): Map<string, string> {
  const parsed = persistedManifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', `Invalid persisted-document manifest ${source}`, {
      details: { source, problems: parsed.error.issues.map((i) => i.message).slice(0, 5) },
    });
  }
  return new Map(Object.entries(parsed.data));
}

/** Loads and merges the manifests of the web and CLI builds (`SPUR_PERSISTED_DOCUMENTS`). */
export function loadPersistedDocuments(paths: readonly string[]): PersistedDocuments {
  const documents = new Map<string, string>();
  for (const path of paths) {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new SpurError('CONFIG_INVALID', `Cannot read persisted-document manifest ${path}`, {
        details: { source: path },
      });
    }
    for (const [hash, text] of parsePersistedManifest(json, path)) documents.set(hash, text);
  }
  return documents;
}
