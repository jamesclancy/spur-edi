import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../schema/index.ts';
import type { Database } from '../src/client.ts';

/**
 * A node-postgres client stand-in: records each statement and answers with queued rows, as
 * arrays when Drizzle asks for array rows. `begin`, `commit` and `set_config` get no rows.
 * `answers` is a queue (one entry per statement) or a function of the statement's SQL.
 */
export function fakeDb(answers: unknown[][] | ((sql: string) => unknown[])) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const query = async (
    q: string | { text: string; values?: unknown[]; rowMode?: string },
    v?: unknown[],
  ) => {
    const text = typeof q === 'string' ? q : q.text;
    statements.push({
      sql: text.replace(/\s+/g, ' ').trim(),
      params: (typeof q === 'string' ? undefined : q.values) ?? v ?? [],
    });
    if (/^(begin|commit|rollback|select set_config)/i.test(text)) return { rows: [], fields: [] };
    const rows = typeof answers === 'function' ? answers(text) : (answers.shift() ?? []);
    return { rows, fields: [] };
  };
  const db = drizzle({ client: { query } as never, schema }) as unknown as Database;
  const sqlOf = () =>
    statements.map((s) => s.sql).filter((s) => !/^(begin|commit|select set_config)/i.test(s));
  return { db, statements, sqlOf };
}
