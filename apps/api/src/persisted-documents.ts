import { readFileSync } from 'node:fs';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

/** Bare SHA-256 hex hash to document text, merged from every loaded manifest (REQ-API-006). */
export type PersistedDocuments = ReadonlyMap<string, string>;

/** A persisted document id: `sha256:<hex>` as GraphQL Codegen writes it, or the bare hex. */
const DOCUMENT_ID = /^(?:sha256:)?([0-9a-f]{64})$/;

/**
 * The one place a persisted document id is normalised (Q-581): the GraphQL Codegen client preset
 * with `hashAlgorithm: 'sha256'` (WP-506) keys its manifest and sends `documentId` as
 * `sha256:<hex>`, while APQ-style clients send the bare hex. Both name the same document, so
 * manifests are stored and lookups made by the bare hex. Null for anything else.
 */
export function persistedDocumentKey(id: string): string | null {
  return DOCUMENT_ID.exec(id)?.[1] ?? null;
}

/**
 * The GraphQL Codegen client preset `persistedDocuments` output (WP-506):
 * `{ "sha256:<hex>": "<document text>" }`. Bare hex keys are accepted too.
 */
export const persistedManifestSchema = z.record(
  z.string().regex(DOCUMENT_ID, 'A SHA-256 hash, as sha256:<hex> or bare hex'),
  z.string().min(1),
);

/**
 * Parses one manifest into bare-hex keys; CONFIG_INVALID names the source, never a document.
 */
export function parsePersistedManifest(json: unknown, source: string): Map<string, string> {
  const parsed = persistedManifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', `Invalid persisted-document manifest ${source}`, {
      details: { source, problems: parsed.error.issues.map((i) => i.message).slice(0, 5) },
    });
  }
  const documents = new Map<string, string>();
  for (const [id, text] of Object.entries(parsed.data)) {
    // The schema checked every key, so each one normalises.
    const key = persistedDocumentKey(id);
    if (key !== null) documents.set(key, text);
  }
  return documents;
}

/**
 * The trusted documents and the hashes that came from the MCP manifest (WP-816, CR-094). A
 * document from the MCP manifest marks its request as an MCP request whatever headers it carries,
 * so the API can tell without trusting the client (WP-839 enforces payload access on it).
 */
export interface PersistedDocumentSet {
  documents: PersistedDocuments;
  mcp: ReadonlySet<string>;
}

/**
 * Loads the app manifests (`SPUR_PERSISTED_DOCUMENTS`) and the MCP server's manifest
 * (`SPUR_MCP_PERSISTED_DOCUMENTS`) into one document map, recording each MCP hash. A hash that
 * is in both counts as MCP.
 */
export function loadPersistedDocumentSet(
  paths: readonly string[],
  mcpPaths: readonly string[],
): PersistedDocumentSet {
  const documents = new Map(loadPersistedDocuments(paths));
  const mcp = new Set<string>();
  for (const [hash, text] of loadPersistedDocuments(mcpPaths)) {
    documents.set(hash, text);
    mcp.add(hash);
  }
  return { documents, mcp };
}

/** Whether a persisted document id names a document of the MCP manifest. */
export function isMcpDocument(set: Pick<PersistedDocumentSet, 'mcp'>, id: string): boolean {
  const key = persistedDocumentKey(id);
  return key !== null && set.mcp.has(key);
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
