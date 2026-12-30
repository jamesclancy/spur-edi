import type { ObjectRef } from '@pothos/core';
import { resolveArrayConnection, resolveOffsetConnection } from '@pothos/plugin-relay';
import {
  ACK_STATES,
  ARTIFACT_KINDS,
  DIRECTIONS,
  EDITYPES,
  ROLES,
  RUN_TRIGGERS,
  SpurError,
  STAGES,
  STATUSES,
} from '@spur/domain';
import type DataLoader from 'dataloader';
import { GraphQLError, Kind, valueFromASTUntyped } from 'graphql';
import { z } from 'zod';
import { builder } from '../builder.ts';

// ---- scalars ----

const isoUtc = z.iso.datetime({ offset: false });

builder.scalarType('DateTime', {
  description: 'ISO 8601 date and time in UTC, for example 2026-12-21T09:30:00Z.',
  serialize: (value) => String(value),
  parseValue: (value) => {
    const parsed = isoUtc.safeParse(value);
    if (!parsed.success) throw new GraphQLError('DateTime must be an ISO 8601 UTC string');
    return parsed.data;
  },
  parseLiteral: (ast) => {
    if (ast.kind !== Kind.STRING || !isoUtc.safeParse(ast.value).success) {
      throw new GraphQLError('DateTime must be an ISO 8601 UTC string');
    }
    return ast.value;
  },
});

builder.scalarType('JSON', {
  description: 'Any JSON value.',
  serialize: (value) => value,
  parseValue: (value) => value,
  parseLiteral: (ast, variables) => valueFromASTUntyped(ast, variables),
});

// ---- enums ----

/** A GraphQL enum whose upper-case values map to the lower-case WP-004 vocabulary. */
export function vocabEnum<const T extends string>(name: string, values: readonly T[]) {
  return builder.enumType(name, {
    values: Object.fromEntries(values.map((v) => [v.toUpperCase(), { value: v }])) as Record<
      Uppercase<T>,
      { value: T }
    >,
  });
}

export const RoleEnum = vocabEnum('Role', ROLES);
export const EditypeEnum = vocabEnum('Editype', EDITYPES);
export const DirectionEnum = vocabEnum('Direction', DIRECTIONS);
export const ArtifactKindEnum = vocabEnum('ArtifactKind', ARTIFACT_KINDS);
export const ArtifactStageEnum = vocabEnum('ArtifactStage', STAGES);
export const ArtifactStatusEnum = vocabEnum('ArtifactStatus', STATUSES);
export const AckStateEnum = vocabEnum('AckState', ACK_STATES);
export const RunTriggerEnum = vocabEnum('RunTrigger', RUN_TRIGGERS);
export const SeverityEnum = vocabEnum('Severity', ['error', 'warning']);

// ---- errors ----

export interface UserErrorShape {
  field: string[] | null;
  code: string;
  message: string;
}

export const UserError = builder.objectRef<UserErrorShape>('UserError').implement({
  description: 'A validation problem with mutation input (REQ-API-004).',
  fields: (t) => ({
    field: t.exposeStringList('field', { nullable: true }),
    code: t.exposeString('code'),
    message: t.exposeString('message'),
  }),
});

/** CR-087: a list field's `includeArchived: Boolean = false`; archived items are left out. */
export const INCLUDE_ARCHIVED = { defaultValue: false } as const;

/** The records not archived, unless `includeArchived` (REQ-API-012). */
export function unarchived<T extends { archivedAt?: string | null }>(
  records: readonly T[],
  includeArchived: boolean | null | undefined,
): T[] {
  return includeArchived === true ? [...records] : records.filter((r) => r.archivedAt == null);
}

export const DeletePayload = builder
  .objectRef<{ deletedId: string | null; errors: UserErrorShape[] }>('DeletePayload')
  .implement({
    fields: (t) => ({
      deletedId: t.exposeID('deletedId', { nullable: true }),
      errors: t.expose('errors', { type: [UserError] }),
    }),
  });

/** A mutation payload: the changed record (null on errors) and `errors: [UserError!]!`. */
export function payloadOf<K extends string, T>(
  name: string,
  key: K,
  type: ObjectRef<typeof builder.$inferSchemaTypes, T>,
) {
  type Shape = { [P in K]: T | null } & { errors: UserErrorShape[] };
  return builder.objectRef<Shape>(name).implement({
    fields: (t) => ({
      // Generic T defeats Pothos' resolver result inference; the shape is checked by Shape.
      [key]: t.field({ type, nullable: true, resolve: (p: Shape) => p[key] as never }),
      errors: t.field({ type: [UserError], resolve: (p: Shape) => p.errors }),
    }),
  });
}

/** The payload for invalid input. */
export function failed<K extends string>(key: K, errors: UserErrorShape[]) {
  return { [key]: null, errors } as { [P in K]: null } & { errors: UserErrorShape[] };
}

/** The payload for a successful change. */
export function done<K extends string, T>(key: K, value: T) {
  return { [key]: value, errors: [] } as unknown as { [P in K]: T } & { errors: UserErrorShape[] };
}

export type Validated<T> = { ok: true; value: T } | { ok: false; errors: UserErrorShape[] };

/**
 * Parses mutation input with a Zod schema (REQ-CON-003). Problems become UserErrors in
 * the payload rather than GraphQL errors (REQ-API-004).
 */
export function validate<T>(schema: z.ZodType<T>, value: unknown, path: string[]): Validated<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    errors: parsed.error.issues.map((issue) => ({
      field: [...path, ...issue.path.map(String)],
      code: 'CONFIG_INVALID',
      message: issue.message,
    })),
  };
}

export function notFound(what: string, id: string): GraphQLError {
  return new GraphQLError(`${what} ${id} not found`, {
    extensions: { code: 'NOT_FOUND' },
    originalError: new SpurError('NOT_FOUND', `${what} not found`, { details: { id } }),
  });
}

/** A required relation through a loader; NOT_FOUND when the record is missing. */
export async function loadOrThrow<T>(
  loader: DataLoader<string, T | null>,
  id: string,
  what: string,
): Promise<T> {
  const found = await loader.load(id);
  if (found === null) throw notFound(what, id);
  return found;
}

/** The record with this id, or null. */
export function byId<T extends { id: string }>(list: readonly T[], id: string | null): T | null {
  return id === null ? null : (list.find((r) => r.id === id) ?? null);
}

/** The record with this id; a NOT_FOUND GraphQL error when it does not exist. */
export function mustGet<T extends { id: string }>(list: readonly T[], id: string, what: string): T {
  const found = byId(list, id);
  if (found === null) throw notFound(what, id);
  return found;
}

/** Replaces the record with the same id, or appends it. */
export function upsert<T extends { id: string }>(list: T[], record: T): T {
  const index = list.findIndex((r) => r.id === record.id);
  if (index === -1) list.push(record);
  else list[index] = record;
  return record;
}

// ---- input schemas shared by modules ----

export const idSchema = z.uuid();
export const codeSchema = z.string().trim().min(1, 'Must not be empty').max(100);
export const nameSchema = z.string().trim().min(1, 'Must not be empty').max(200);

/** Drops null and undefined so optional GraphQL input fields parse as Zod optionals. */
export function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v != null)) as T;
}

/** An optional input where null means the same as leaving it out. */
export const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((v) => v ?? undefined);

type Defined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };

/** Drops undefined fields, so spreading an input over a record keeps what was left out. */
export function defined<T extends object>(value: T): Defined<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as never;
}

// ---- connections (REQ-API-002) ----

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

/** `XConnection` and `XEdge` types for a node type, named after the node. */
export function connectionOf<T>(node: ObjectRef<typeof builder.$inferSchemaTypes, T>) {
  const name = node.name;
  return builder.connectionObject(
    { type: node, name: `${name}Connection` },
    { name: `${name}Edge` },
  );
}

/** `first` and `after`, the only paging arguments in the section 13 outline. */
export const pageArgs = () =>
  builder.args((t) => ({
    first: t.int({ validate: { int: true, nonnegative: true } }),
    after: t.string(),
  }));

const connectionArgs = (args: { first?: number | null; after?: string | null }) => ({
  args: { first: args.first ?? DEFAULT_PAGE_SIZE, after: args.after ?? null },
  defaultSize: DEFAULT_PAGE_SIZE,
  maxSize: MAX_PAGE_SIZE,
});

/** One page read from a source, with the same limits and cursors as `page`. */
export function pageFrom<T>(
  args: { first?: number | null; after?: string | null },
  read: (slice: { offset: number; limit: number }) => Promise<T[]>,
) {
  return resolveOffsetConnection(connectionArgs(args), ({ offset, limit }) =>
    // A forged cursor can carry any number.
    read({ offset: Number.isSafeInteger(offset) ? Math.max(0, offset) : 0, limit }),
  );
}

/**
 * One page of an in-memory list: `first` defaults to 50 and is clamped to 200 (Q-011);
 * cursors are opaque base64 offsets.
 */
export function page<T>(
  args: { first?: number | null; after?: string | null },
  items: readonly T[],
) {
  return resolveArrayConnection(connectionArgs(args), items);
}

const keysetCursorSchema = z.strictObject({
  a: z.string().min(1).nullable(),
  s: z
    .number()
    .int()
    .min(0)
    .max(2 * MAX_PAGE_SIZE),
});

/** Most items one keyset read asks a store for, skipped ones included (the search index's cap). */
const KEYSET_READ_CAP = 500;

/**
 * Edge cursor of a keyset page: the store cursor the page was read after (`a`) and how many of
 * its items to skip (`s`). The last edge carries the store's own end cursor, so paging with
 * `pageInfo.endCursor` never re-reads; any edge's cursor resumes right after that edge.
 */
const encodeKeyset = (a: string | null, s: number) =>
  Buffer.from(JSON.stringify({ a, s }), 'utf8').toString('base64url');

function decodeKeyset(cursor: string): { a: string | null; s: number } {
  try {
    return keysetCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new GraphQLError('Invalid cursor', { extensions: { code: 'BAD_USER_INPUT' } });
  }
}

/**
 * One Relay page over a keyset store read (REQ-API-002): `first` defaults to 50 and is clamped
 * to 200; `read` gets the store cursor and how many items to return.
 */
export async function keysetPage<T>(
  args: { first?: number | null; after?: string | null },
  read: (
    after: string | null,
    limit: number,
  ) => Promise<{ items: T[]; endCursor: string | null; hasNextPage: boolean }>,
) {
  const { a, s } = args.after == null ? { a: null, s: 0 } : decodeKeyset(args.after);
  // A page resumed from a middle edge may come out shorter, never longer, than asked.
  const first = Math.min(args.first ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, KEYSET_READ_CAP - s);
  const empty = { hasPreviousPage: s > 0 || a !== null, startCursor: null, endCursor: null };
  if (first === 0) {
    const probe = await read(a, s + 1);
    return {
      edges: [],
      pageInfo: { ...empty, hasNextPage: probe.items.length > s || probe.hasNextPage },
    };
  }
  const found = await read(a, s + first);
  const items = found.items.slice(s, s + first);
  const hasNextPage = found.items.length > s + first || found.hasNextPage;
  const lastIsEnd = found.items.length === s + items.length && found.endCursor !== null;
  const edges = items.map((node, i) => ({
    node,
    cursor:
      i === items.length - 1 && lastIsEnd
        ? encodeKeyset(found.endCursor, 0)
        : encodeKeyset(a, s + i + 1),
  }));
  // A store may stop reading before it fills a page (a sparse filter over a bounded scan) and
  // hand back fewer items than were skipped, even none. Everything before its cursor has been
  // read, so the page still ends there and a client can go on from it.
  const endCursor =
    edges.at(-1)?.cursor ??
    (found.endCursor !== null && found.items.length <= s ? encodeKeyset(found.endCursor, 0) : null);
  return {
    edges,
    pageInfo: {
      hasNextPage,
      hasPreviousPage: empty.hasPreviousPage,
      startCursor: edges[0]?.cursor ?? null,
      endCursor,
    },
  };
}
