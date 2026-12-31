import { describe, expect, it } from 'vitest';
import { type CodeListEntry, MAX_ROW_SAVE_ENTRIES } from '../src/lib/code-lists';
import {
  CODE_LIST_CSV_MAX_BYTES,
  type CodeListSaverDeps,
  countDifferences,
  describeResult,
  fromGenerated,
  type ImportedCodeList,
  isUnchanged,
  needsChoice,
  planCodeLists,
  saveCodeLists,
  type TenantCodeList,
} from '../src/lib/grammars/code-list-saver';

// WP-916: the code-list saver over an in-memory tenant (invented data only, ADR-012).

type Stored = TenantCodeList & { entries: CodeListEntry[] };

const entry = (key: string, meaning: string): CodeListEntry => ({ key, values: { meaning } });
const imported = (code: string, entries: CodeListEntry[], name = `Demo ${code}`) =>
  ({ code, name, columns: ['meaning'], entries }) satisfies ImportedCodeList;

/** A fake tenant: upsert behaves as the API does, and failures can be planted per code. */
function tenant(initial: Stored[] = []) {
  const lists = initial.map((l) => ({ ...l, entries: [...l.entries] }));
  const calls: string[] = [];
  const failUpsert = new Set<string>();
  const throwUpsert = new Set<string>();
  const failCsv = new Set<string>();
  let next = 1;
  const deps: CodeListSaverDeps = {
    listCodeLists: async () => lists.map(({ entries: _e, ...l }) => l),
    loadEntries: async (id) => [...(lists.find((l) => l.id === id)?.entries ?? [])],
    upsert: async (input) => {
      calls.push(`upsert ${input.code}${input.id ? ` ${input.id}` : ''}`);
      if (throwUpsert.has(input.code)) throw new Error('network down');
      if (failUpsert.has(input.code)) {
        return { id: null, errors: [{ field: ['input'], code: 'CONFIG_INVALID', message: 'bad' }] };
      }
      const found = lists.find((l) => l.id === input.id);
      if (input.id === undefined && lists.some((l) => l.code === input.code)) {
        return { id: null, errors: [{ code: 'CONFLICT', message: 'code taken' }] };
      }
      const row: Stored = found ?? {
        id: `cl-${next++}`,
        code: input.code,
        name: input.name,
        columns: input.columns,
        entries: [],
      };
      Object.assign(row, { name: input.name, columns: input.columns });
      if (input.entries) row.entries = [...input.entries];
      if (!found) lists.push(row);
      return { id: row.id, errors: [] };
    },
    replaceEntriesFromCsv: async (listId, csv, filename) => {
      calls.push(`csv ${listId} ${filename}`);
      const list = lists.find((l) => l.id === listId);
      if (!list || failCsv.has(list.code)) {
        return { errors: [{ code: 'CONFIG_INVALID', message: 'Line 2: broken' }] };
      }
      const [, ...rows] = csv.trimEnd().split('\r\n');
      list.entries = rows.map((r) => {
        const [key = '', meaning = ''] = r.split(',');
        return entry(key, meaning);
      });
      return { errors: [] };
    },
  };
  return { lists, calls, deps, failUpsert, throwUpsert, failCsv };
}

const KIND = imported('zz_demo_kind', [entry('G', 'Demo goods'), entry('S', 'Demo service')]);
const CUR = imported('zz_demo_cur', [entry('ZEU', 'Demo euro'), entry('ZUD', 'Demo dollar')]);

describe('WP-916 code-list saver', () => {
  it('REQ-CL-002 turns a generated list into upsert input with entries sorted by key', () => {
    expect(
      fromGenerated({
        code: 'zz',
        name: 'Demo',
        columns: ['meaning'],
        entries: { S: { meaning: 'Demo service' }, G: { meaning: 'Demo goods' } },
      }),
    ).toEqual(imported('zz', [entry('G', 'Demo goods'), entry('S', 'Demo service')], 'Demo'));
  });

  it('REQ-CL-001 counts added, removed and changed entries', () => {
    const before = [entry('A', 'a'), entry('B', 'b'), entry('C', 'c')];
    const after = [entry('A', 'a'), entry('B', 'changed'), entry('D', 'd')];
    expect(countDifferences(before, after)).toBe(3);
    expect(countDifferences(before, before)).toBe(0);
    // An empty value is the same as no value.
    expect(
      countDifferences([{ key: 'A', values: { meaning: '' } }], [{ key: 'A', values: {} }]),
    ).toBe(0);
  });

  it('AC1 REQ-CL-001 creates two new lists with their entries', async () => {
    const t = tenant();
    const plan = await planCodeLists([KIND, CUR], t.deps);
    expect(plan.map((p) => p.existing)).toEqual([null, null]);
    expect(plan.some(needsChoice)).toBe(false);
    const results = await saveCodeLists(plan, {}, t.deps);
    expect(results.map((r) => [r.code, r.outcome, r.entries])).toEqual([
      ['zz_demo_kind', 'created', 2],
      ['zz_demo_cur', 'created', 2],
    ]);
    expect(t.lists.map((l) => [l.code, l.name, l.entries])).toEqual([
      [KIND.code, KIND.name, KIND.entries],
      [CUR.code, CUR.name, CUR.entries],
    ]);
  });

  it('AC2 REQ-CL-001 offers a choice for an existing list and shows how many entries differ', async () => {
    const t = tenant([
      {
        id: 'old',
        code: KIND.code,
        name: KIND.name,
        columns: ['meaning'],
        entries: [entry('G', 'Old goods')],
      },
    ]);
    const [item] = await planCodeLists([KIND], t.deps);
    expect(item).toMatchObject({ existing: { id: 'old' }, differences: 2, detailsDiffer: false });
    expect(needsChoice(item as never)).toBe(true);
  });

  for (const choice of ['keep', 'skip', undefined] as const) {
    it(`AC2 REQ-CL-001 ${choice ?? 'no choice (keep)'} leaves an existing list as it was`, async () => {
      const old = [entry('G', 'Old goods')];
      const t = tenant([
        { id: 'old', code: KIND.code, name: 'Old name', columns: ['meaning'], entries: old },
      ]);
      const plan = await planCodeLists([KIND], t.deps);
      const results = await saveCodeLists(plan, choice ? { [KIND.code]: choice } : {}, t.deps);
      expect(results[0]?.outcome).toBe(choice === 'skip' ? 'skipped' : 'kept');
      expect(t.calls).toEqual([]);
      expect(t.lists[0]).toMatchObject({ name: 'Old name', entries: old });
    });
  }

  it('AC2 REQ-CL-001 replace saves the imported name, columns and entries on the same list', async () => {
    const t = tenant([
      { id: 'old', code: KIND.code, name: 'Old', columns: ['meaning'], entries: [entry('X', 'x')] },
    ]);
    const plan = await planCodeLists([KIND], t.deps);
    expect(plan[0]).toMatchObject({ detailsDiffer: true });
    const results = await saveCodeLists(plan, { [KIND.code]: 'replace' }, t.deps);
    expect(results[0]?.outcome).toBe('replaced');
    expect(t.calls).toEqual([`upsert ${KIND.code} old`]);
    expect(t.lists).toHaveLength(1);
    expect(t.lists[0]).toMatchObject({ id: 'old', name: KIND.name, entries: KIND.entries });
  });

  it('AC3 REQ-CL-001 reports a failed list, saves the others, and a second run adds no duplicates', async () => {
    const t = tenant();
    t.failUpsert.add(KIND.code);
    const third = imported('zz_demo_unit', [entry('ZZ', 'Demo unit')]);
    const results = await saveCodeLists(
      await planCodeLists([KIND, CUR, third], t.deps),
      {},
      t.deps,
    );
    expect(results.map((r) => r.outcome)).toEqual(['failed', 'created', 'created']);
    expect(results[0]?.message).toBe('CONFIG_INVALID: bad');
    expect(describeResult(results[0] as never)).toBe(
      'zz_demo_kind: not saved. CONFIG_INVALID: bad',
    );

    t.failUpsert.clear();
    const again = await planCodeLists([KIND, CUR, third], t.deps);
    expect(again.map(isUnchanged)).toEqual([false, true, true]);
    const second = await saveCodeLists(again, {}, t.deps);
    expect(second.map((r) => r.outcome)).toEqual(['created', 'unchanged', 'unchanged']);
    expect(t.lists.map((l) => l.code).sort()).toEqual([CUR.code, KIND.code, third.code].sort());
  });

  it('AC3 REQ-CL-001 a request that throws fails its list only', async () => {
    const t = tenant();
    t.throwUpsert.add(CUR.code);
    const results = await saveCodeLists(await planCodeLists([CUR, KIND], t.deps), {}, t.deps);
    expect(results.map((r) => r.outcome)).toEqual(['failed', 'created']);
    expect(results[0]?.message).toBe('The request failed: network down');
  });

  describe('size handling (Deliverable 3)', () => {
    const big = (n: number, meaning = (i: number) => `Demo ${i}`) =>
      imported(
        'zz_demo_big',
        Array.from({ length: n }, (_, i) => entry(`K${String(i).padStart(6, '0')}`, meaning(i))),
      );
    const LARGE = big(MAX_ROW_SAVE_ENTRIES + 1);

    it('REQ-CL-001 creates a list above the row-save limit empty, then imports its entries by CSV', async () => {
      const t = tenant();
      const results = await saveCodeLists(await planCodeLists([LARGE], t.deps), {}, t.deps);
      expect(results[0]?.outcome).toBe('created');
      expect(t.calls).toEqual(['upsert zz_demo_big', 'csv cl-1 zz_demo_big.csv']);
      expect(t.lists[0]?.entries).toHaveLength(MAX_ROW_SAVE_ENTRIES + 1);
    });

    it('REQ-CL-001 a failed CSV import is reported for its list', async () => {
      const t = tenant();
      t.failCsv.add(LARGE.code);
      const results = await saveCodeLists(await planCodeLists([LARGE], t.deps), {}, t.deps);
      expect(results[0]).toMatchObject({
        outcome: 'failed',
        message: 'CONFIG_INVALID: Line 2: broken',
      });
    });

    it('REQ-CL-001 replaces a large list by CSV and then its name', async () => {
      const t = tenant([
        {
          id: 'old',
          code: LARGE.code,
          name: 'Old',
          columns: ['meaning'],
          entries: [entry('A', 'a')],
        },
      ]);
      const plan = await planCodeLists([LARGE], t.deps);
      const results = await saveCodeLists(plan, { [LARGE.code]: 'replace' }, t.deps);
      expect(results[0]?.outcome).toBe('replaced');
      expect(t.calls).toEqual(['csv old zz_demo_big.csv', 'upsert zz_demo_big old']);
      expect(t.lists[0]).toMatchObject({ name: LARGE.name });
    });

    it('REQ-CL-001 replaces a large list with the same name by CSV alone', async () => {
      const t = tenant([
        { id: 'old', code: LARGE.code, name: LARGE.name, columns: ['meaning'], entries: [] },
      ]);
      const plan = await planCodeLists([LARGE], t.deps);
      await saveCodeLists(plan, { [LARGE.code]: 'replace' }, t.deps);
      expect(t.calls).toEqual(['csv old zz_demo_big.csv']);
    });

    it('REQ-CL-001 stops a large replace that changes the columns with a clear message', async () => {
      const t = tenant([
        { id: 'old', code: LARGE.code, name: LARGE.name, columns: ['text'], entries: [] },
      ]);
      const plan = await planCodeLists([LARGE], t.deps);
      const [result] = await saveCodeLists(plan, { [LARGE.code]: 'replace' }, t.deps);
      expect(result?.outcome).toBe('failed');
      expect(result?.message).toContain('Change its columns on the Code lists screen first');
      expect(t.calls).toEqual([]);
    });

    it('REQ-CL-001 stops a list larger than a CSV import may carry with a clear message', async () => {
      const filler = 'x'.repeat(Math.ceil(CODE_LIST_CSV_MAX_BYTES / (MAX_ROW_SAVE_ENTRIES + 1)));
      const huge = big(MAX_ROW_SAVE_ENTRIES + 1, () => filler);
      const t = tenant();
      const [result] = await saveCodeLists(await planCodeLists([huge], t.deps), {}, t.deps);
      expect(result?.outcome).toBe('failed');
      expect(describeResult(result as never)).toContain(
        'more than one request may carry (a CSV import reads at most 10,485,760 bytes)',
      );
      expect(t.calls).toEqual([]);
    });
  });

  it('REQ-CL-001 describes every outcome', () => {
    const r = (outcome: never, entries = 2) => describeResult({ code: 'zz', outcome, entries });
    expect(r('created' as never)).toBe('zz: created with 2 entries.');
    expect(r('replaced' as never, 1)).toBe('zz: replaced; it now has 1 entry.');
    expect(r('kept' as never)).toBe('zz: the existing list was kept as it was.');
    expect(r('skipped' as never)).toBe('zz: skipped; nothing was saved.');
    expect(r('unchanged' as never)).toBe('zz: already saved with the same entries.');
    expect(r('failed' as never)).toBe('zz: not saved.');
  });
});
