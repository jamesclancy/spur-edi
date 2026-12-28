import type { config as MssqlConfig } from 'mssql';
import type { DatabaseValue, MssqlConnect, MssqlRows } from '../src/database/index.ts';
import type { OrderIn } from './database-suite.ts';

// The recorded fake connection of the `mssql` dialect (Q-746 point 3): it stands in for the
// `mssql` driver below the dialect, records every statement with its inputs and every
// transaction step, and answers the statements the adapter suite makes from two in-memory
// tables shaped like the partnerdb twin. A statement it does not know fails as SQL Server's
// syntax error (102), a duplicate key as 2627, a wrong password as a failed login.

interface OrderOut {
  id: number;
  order_no: string;
  exported: boolean;
}
type Row = Record<string, DatabaseValue>;
interface Tables {
  orders_out: OrderOut[];
  orders_in: Row[];
}

const requestError = (number: number) =>
  Object.assign(new Error(`request failed ${number}`), { code: 'EREQUEST', number });
const columnsOf = (list: string) => list.split(', ').map((c) => c.replace(/^\[(.*)\]$/, '$1'));

const CAPPED = /^SELECT TOP \((\d+)\) \* FROM \(\n([\s\S]*)\n\) AS spur_rows(?: ORDER BY \[id\])?$/;
const READ = /^SELECT id, order_no FROM orders_out WHERE (.+) ORDER BY id OFFSET 0 ROWS$/;
const MARK = /^UPDATE orders_out SET exported = 1 WHERE id = @p1$/;
const INSERT = /^INSERT INTO \[orders_in\] \((.+)\) VALUES \((.+)\)$/;
const MERGE =
  /^MERGE INTO \[orders_in\] WITH \(HOLDLOCK\) AS spur_target USING \(VALUES \((.+?)\)\) AS spur_source \((.+?)\) ON (.+?)(?: WHEN MATCHED THEN UPDATE SET (.+?))? WHEN NOT MATCHED THEN INSERT \((.+?)\) VALUES \((.+?)\);$/;

function insertRow(t: Tables, row: Row): void {
  if (t.orders_in.some((r) => r.id === row.id || r.order_no === row.order_no)) {
    throw requestError(2627);
  }
  t.orders_in.push({ note: null, ...row });
}

function answer(t: Tables, text: string, params: readonly DatabaseValue[], out?: MssqlRows) {
  const capped = CAPPED.exec(text);
  if (capped !== null) {
    const inner = capped[2] as string;
    if (inner === 'SELECT * FROM [orders_in] WHERE 1 = 0') return 0;
    const where = READ.exec(inner)?.[1];
    const keep =
      where === 'id > COALESCE(@p1, 0)'
        ? (r: OrderOut) => r.id > Number(params[0] ?? 0)
        : where === 'exported = 0'
          ? (r: OrderOut) => !r.exported
          : undefined;
    if (keep === undefined) throw requestError(102);
    const rows = t.orders_out.filter(keep).slice(0, Number(capped[1]));
    out?.columns({ id: { type: 'bigint' }, order_no: { type: 'nvarchar' } });
    for (const r of rows) out?.row({ id: String(r.id), order_no: r.order_no });
    return 0;
  }
  if (MARK.test(text)) {
    const row = t.orders_out.find((r) => r.id === Number(params[0]));
    if (row !== undefined) row.exported = true;
    return row === undefined ? 0 : 1;
  }
  const insert = INSERT.exec(text);
  if (insert !== null) {
    insertRow(
      t,
      Object.fromEntries(columnsOf(insert[1] as string).map((c, i) => [c, params[i] ?? null])),
    );
    return 1;
  }
  const merge = MERGE.exec(text);
  if (merge !== null) {
    const source = Object.fromEntries(
      columnsOf(merge[2] as string).map((c, i) => [c, params[i] ?? null]),
    );
    const keys = [...(merge[3] as string).matchAll(/spur_target\.\[(\w+)\]/g)].map(
      (m) => m[1] as string,
    );
    const match = t.orders_in.find((r) => keys.every((k) => r[k] === source[k]));
    if (match === undefined) insertRow(t, source);
    else
      for (const c of [...(merge[4] ?? '').matchAll(/\[(\w+)\] = /g)].map((m) => m[1] as string)) {
        match[c] = source[c] ?? null;
      }
    return 1;
  }
  throw requestError(102);
}

export function createMssqlFake() {
  const state = {
    tables: { orders_out: [], orders_in: [] } as Tables,
    /** Every statement and transaction step, in order. */
    log: [] as { text: string; params: readonly DatabaseValue[] }[],
    configs: [] as MssqlConfig[],
    password: 'mssql-fake-password',
    /** Thrown by connect, when set. */
    connectError: undefined as unknown,
  };
  const clone = (t: Tables): Tables => structuredClone(t);
  const connect: MssqlConnect = async (config) => {
    state.configs.push(config);
    if (state.connectError !== undefined) throw state.connectError;
    if (config.password !== state.password) {
      throw Object.assign(new Error('Login failed'), { code: 'ELOGIN' });
    }
    let work: Tables | undefined;
    const step = (text: string) => state.log.push({ text, params: [] });
    return {
      async query(text, params, out) {
        state.log.push({ text, params: [...params] });
        return answer(work ?? state.tables, text, params, out);
      },
      async begin() {
        step('BEGIN');
        work = clone(state.tables);
      },
      async commit() {
        step('COMMIT');
        if (work !== undefined) state.tables = work;
        work = undefined;
      },
      async rollback() {
        step('ROLLBACK');
        work = undefined;
      },
      async close() {},
      destroy() {},
    };
  };
  const harness = {
    reset: async () => {
      state.tables = { orders_out: [], orders_in: [] };
      state.log = [];
    },
    addOrders: async (count: number, from = 1) => {
      for (let i = from; i < from + count; i++) {
        state.tables.orders_out.push({ id: i, order_no: `PO-${i}`, exported: false });
      }
    },
    exportedCount: async () => state.tables.orders_out.filter((r) => r.exported).length,
    ordersIn: async (): Promise<OrderIn[]> =>
      [...state.tables.orders_in]
        .sort((a, b) => Number(a.id) - Number(b.id))
        .map((r) => ({
          id: String(r.id),
          order_no: String(r.order_no),
          note: (r.note ?? null) as string | null,
        })),
    insertOrderIn: async (row: OrderIn) => {
      state.tables.orders_in.push({ id: Number(row.id), order_no: row.order_no, note: row.note });
    },
  };
  return { connect, state, harness };
}
