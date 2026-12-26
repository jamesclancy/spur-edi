import {
  type DatabaseConnectOptions,
  type DatabaseDialect,
  type DatabaseRow,
  type DatabaseSession,
  type DatabaseValue,
  pgDialect,
} from '../src/database/index.ts';
import { ChannelFailure } from '../src/errors.ts';

export interface FakeStatement {
  sql: string;
  params: readonly DatabaseValue[];
}

/**
 * A fake `postgres` dialect for adapter logic (WP-707 test plan): `rows` is the source table,
 * read in order with `id` above the first parameter when it is not null; statements are kept
 * per transaction and land in `committed` only on commit.
 */
export function createFakeDialect(rows: DatabaseRow[] = []) {
  const state = {
    rows,
    connects: [] as DatabaseConnectOptions[],
    selects: [] as (FakeStatement & { maxRows: number })[],
    committed: [] as FakeStatement[],
    rolledBack: 0,
    readOnly: [] as boolean[],
    /** The password the fake accepts. */
    password: 'db-secret-password',
    /** Thrown by connect, when set. */
    connectError: undefined as unknown,
    /** The column `params[0]` is compared with (the watermark column). */
    filterColumn: 'id',
    /** Statement number (1-based) that fails with a constraint violation. */
    failAt: undefined as number | undefined,
  };
  const dialect: DatabaseDialect = {
    ...pgDialect,
    async connect(options) {
      state.connects.push(options);
      if (state.connectError !== undefined) throw state.connectError;
      if (options.password !== state.password) throw new ChannelFailure('auth');
      let pending: FakeStatement[] | undefined;
      const session: DatabaseSession = {
        async select(sql, params, { maxRows, accept }) {
          state.selects.push({ sql, params, maxRows });
          const after = params[0] ?? null;
          const out: DatabaseRow[] = [];
          for (const row of state.rows) {
            if (out.length >= maxRows) break;
            if (after !== null && Number(row[state.filterColumn]) <= Number(after)) continue;
            if (accept !== undefined && !accept(row)) break;
            out.push(row);
          }
          return out;
        },
        async execute(sql, params) {
          const list = pending ?? state.committed;
          list.push({ sql, params });
          if (state.failAt !== undefined && list.length === state.failAt) {
            throw new ChannelFailure('rejected');
          }
          return 1;
        },
        async begin(opts) {
          state.readOnly.push(opts?.readOnly === true);
          pending = [];
        },
        async commit() {
          state.committed.push(...(pending ?? []));
          pending = undefined;
        },
        async rollback() {
          state.rolledBack++;
          pending = undefined;
        },
        async close() {},
      };
      return session;
    },
  };
  return { dialect, state };
}
