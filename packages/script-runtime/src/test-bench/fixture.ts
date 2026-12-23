import { withoutSecretKeys } from '@spur/domain';
import type {
  CompiledCodeList,
  CounterAllocation,
  ScriptContextData,
  StateEntry,
  TrackingStore,
} from '@spur/ports';
import { z } from 'zod';

// The context fixture of a mapping test case (`mapping_test_case.ctx_fixture`), decided in Q-227
// point 1 (and the Q-016 decision it records). Every field is optional; the defaults below make a
// case without a fixture deterministic. Fixture data is inline (Q-227 point 4): nothing comes from
// the tenant's live configuration.

/** `now` when the fixture sets none (Q-227). */
export const DEFAULT_FIXTURE_NOW = '2026-01-01T00:00:00.000Z';
/** `randomSeed` when the fixture sets none. */
export const DEFAULT_FIXTURE_RANDOM_SEED = 'spur-test-bench';
/** `route.code` when the fixture sets none. */
export const DEFAULT_FIXTURE_ROUTE = 'TEST';
/** Partners when the fixture sets none. */
export const DEFAULT_FIXTURE_PARTNERS = {
  from: { code: 'FROM', name: 'From partner', attributes: {} },
  to: { code: 'TO', name: 'To partner', attributes: {} },
} as const;

const identifier = z.strictObject({ qualifier: z.string(), value: z.string() });

const partner = (fallback: { code: string; name: string }) =>
  z
    .strictObject({
      code: z.string().min(1).default(fallback.code),
      name: z.string().default(fallback.name),
      attributes: z.record(z.string(), z.json()).default({}),
    })
    .default({ ...fallback, attributes: {} });

const codeList = z.strictObject({
  columns: z.array(z.string().min(1)),
  /** Entries by key, each a value by column. */
  entries: z.record(z.string(), z.record(z.string(), z.string())),
});

/**
 * A counter's start value (Q-227): the value the first `ctx.counters.next` returns. A positive
 * integer, as a JSON number or a decimal string.
 */
const counterValue = z.union([
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  z.string().regex(/^[1-9][0-9]*$/, { message: 'must be a positive integer' }),
]);

const expectSchema = z
  .strictObject({
    outcome: z.enum(['ok', 'skip', 'fail']).default('ok'),
    /** The tenant code of `ctx.fail`; only with outcome `fail`. Omitted: any code passes. */
    code: z.string().min(1).optional(),
  })
  .refine((e) => e.code === undefined || e.outcome === 'fail', {
    message: 'code is allowed only with outcome fail',
    path: ['code'],
  });

/**
 * The context fixture (Q-227): validates `ctxFixture` for `upsertMappingTestCase` (WP-503) and
 * `ctx.json` for `spur mapping test`. Unknown keys and secret-named keys are rejected, as in the
 * `packages/domain` base schema (REQ-DB-006).
 *
 * `counters` holds start values: `{ po: 41 }` makes the first `ctx.counters.next('po')` return
 * `41`.
 *
 * Defaults: route code `TEST`; partners `FROM` and `TO` with no attributes; envelope
 * `{ test: false }`; `now` 2026-01-01T00:00:00Z; random seed `spur-test-bench`; no code lists,
 * counters or state; `expect` outcome `ok`.
 */
export const ctxFixtureSchema = withoutSecretKeys(
  z.strictObject({
    route: z.strictObject({ code: z.string() }).default({ code: DEFAULT_FIXTURE_ROUTE }),
    partners: z
      .strictObject({
        from: partner(DEFAULT_FIXTURE_PARTNERS.from),
        to: partner(DEFAULT_FIXTURE_PARTNERS.to),
      })
      .default({
        from: { ...DEFAULT_FIXTURE_PARTNERS.from, attributes: {} },
        to: { ...DEFAULT_FIXTURE_PARTNERS.to, attributes: {} },
      }),
    envelope: z
      .strictObject({
        controlRef: z.string().optional(),
        test: z.boolean().default(false),
        sender: identifier.optional(),
        receiver: identifier.optional(),
      })
      .default({ test: false }),
    /** The run clock, an ISO instant; normalised to UTC milliseconds. */
    now: z.iso
      .datetime({ offset: true })
      .transform((v) => new Date(v).toISOString())
      .default(DEFAULT_FIXTURE_NOW),
    randomSeed: z.string().default(DEFAULT_FIXTURE_RANDOM_SEED),
    /** Code lists by code (the name `ctx.codes.lookup` takes). */
    codeLists: z.record(z.string().min(1), codeList).default({}),
    /**
     * Start values by stored key (`<key>`, `<key>@CCYYMMDD`, `<key>@CCYY`, Q-240): the first
     * `next` of a key returns its start value; a key without one starts at 1.
     */
    counters: z.record(z.string().min(1), counterValue).default({}),
    /** State values by namespace, then key. */
    state: z.record(z.string().min(1), z.record(z.string().min(1), z.json())).default({}),
    expect: expectSchema.default({ outcome: 'ok' }),
  }),
);

export type CtxFixtureInput = z.input<typeof ctxFixtureSchema>;
export type CtxFixture = z.output<typeof ctxFixtureSchema>;

/** One problem in a fixture, with the field path as a dotted string. */
export interface FixtureIssue {
  path: string;
  message: string;
}

export type FixtureParseResult =
  { ok: true; fixture: CtxFixture } | { ok: false; issues: FixtureIssue[] };

/** Parses a fixture (`null` or `undefined` is the empty fixture) and lists every bad field. */
export function parseCtxFixture(value: unknown): FixtureParseResult {
  const parsed = ctxFixtureSchema.safeParse(value ?? {});
  if (parsed.success) return { ok: true, fixture: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((i) => ({
      path: i.path.map(String).join('.') || '(fixture)',
      message: i.message,
    })),
  };
}

/** `ctx.route`, `ctx.partners` and `ctx.envelope` from the fixture. */
export function fixtureContext(fixture: CtxFixture): ScriptContextData {
  const { envelope } = fixture;
  return {
    route: { code: fixture.route.code },
    partners: fixture.partners,
    envelope: {
      test: envelope.test,
      ...(envelope.controlRef === undefined ? {} : { controlRef: envelope.controlRef }),
      ...(envelope.sender === undefined ? {} : { sender: envelope.sender }),
      ...(envelope.receiver === undefined ? {} : { receiver: envelope.receiver }),
    },
  };
}

/** The fixture's code lists as snapshot lists, in key order; the code stands in for id and name. */
export function fixtureCodeLists(fixture: CtxFixture): CompiledCodeList[] {
  return Object.entries(fixture.codeLists).map(([code, list]) => ({
    id: code,
    code,
    name: code,
    ...list,
  }));
}

/**
 * The read side of a memory tracking store holding the fixture's counters and state. A test run
 * has no earlier attempt, so no counter allocations exist; state entries are at version 1.
 */
export function fixtureTracking(
  fixture: CtxFixture,
): Pick<TrackingStore, 'getCounter' | 'listCounterAllocations' | 'getState'> {
  // The store holds the last value allocated; `next` returns it plus one (WP-204), so a start
  // value S is stored as S - 1 (Q-227 "start values").
  const counters = new Map(Object.entries(fixture.counters).map(([k, v]) => [k, BigInt(v) - 1n]));
  return {
    getCounter: async (_tenantId: string, key: string) => counters.get(key) ?? null,
    listCounterAllocations: async (): Promise<CounterAllocation[]> => [],
    getState: async (_tenantId: string, namespace: string, key: string) => {
      const entries = Object.hasOwn(fixture.state, namespace)
        ? fixture.state[namespace]
        : undefined;
      if (entries === undefined || !Object.hasOwn(entries, key)) return null;
      const entry: StateEntry = { namespace, key, value: entries[key], version: 1 };
      return entry;
    },
  };
}
