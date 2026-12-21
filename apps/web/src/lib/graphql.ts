import type { TypedDocumentString } from '../gql/graphql';

export type Document<R, V> = TypedDocumentString<R, V>;

/** Production sends every operation by hash only (REQ-API-006); development sends the text. */
export const PERSISTED = process.env.NODE_ENV === 'production';

export function operationName(doc: { toString(): string }): string | undefined {
  return /\b(?:query|mutation|subscription)\s+(\w+)/.exec(doc.toString())?.[1];
}

/**
 * The JSON body for one operation. Persisted mode sends `documentId`, the manifest key from
 * src/gql/persisted-documents.json, as GraphQL Yoga's persisted operations plugin reads it.
 */
export function requestBody<R, V>(
  doc: Document<R, V>,
  variables: V | undefined,
  persisted = PERSISTED,
) {
  const base = { operationName: operationName(doc), variables: variables ?? {} };
  if (!persisted) return { ...base, query: doc.toString() };
  const hash: unknown = doc.__meta__?.hash;
  if (typeof hash !== 'string') throw new Error(`No persisted hash for ${base.operationName}`);
  return { ...base, documentId: hash };
}

export interface GraphQLErrorShape {
  message: string;
  extensions?: { code?: string };
}

export class GraphQLRequestError extends Error {
  constructor(
    readonly errors: GraphQLErrorShape[],
    readonly status: number,
  ) {
    super(errors.map((e) => e.message).join('; ') || `GraphQL request failed with ${status}`);
  }
}

/** Reads a GraphQL response: data on success, GraphQLRequestError on errors or a bad status. */
export async function readResponse<R>(response: Response): Promise<R> {
  const json = (await response.json().catch(() => ({}))) as {
    data?: R;
    errors?: GraphQLErrorShape[];
  };
  if (json.errors?.length || json.data == null) {
    throw new GraphQLRequestError(json.errors ?? [], response.status);
  }
  return json.data;
}

/** Tenant slugs as the API defines them; anything else never reaches the `x-spur-tenant` header. */
export const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
