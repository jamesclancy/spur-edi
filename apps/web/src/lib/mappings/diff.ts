// Line diff between two mapping sources (WP-511 publish dialog, REQ-SCR-011). A plain LCS over
// lines: mapping sources are small (the compiler caps them), so the quadratic table is fine.

export interface DiffLine {
  op: ' ' | '-' | '+';
  text: string;
}

const MAX_CELLS = 4_000_000;

/** The lines of `before` and `after` with `-` for removed, `+` for added and ` ` for kept. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  if (a.length * b.length > MAX_CELLS) {
    return [
      ...a.map((text) => ({ op: '-' as const, text })),
      ...b.map((text) => ({ op: '+' as const, text })),
    ];
  }
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * w + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if ((lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)) {
      out.push({ op: '-', text: a[i] ?? '' });
      i += 1;
    } else {
      out.push({ op: '+', text: b[j] ?? '' });
      j += 1;
    }
  }
  for (; i < a.length; i += 1) out.push({ op: '-', text: a[i] ?? '' });
  for (; j < b.length; j += 1) out.push({ op: '+', text: b[j] ?? '' });
  return out;
}

export interface SideBySideRow {
  /** Line numbers in `before` and `after`; null where the side has no line. */
  left: { no: number; text: string } | null;
  right: { no: number; text: string } | null;
  op: 'same' | 'changed' | 'removed' | 'added';
}

/**
 * The line diff as side-by-side rows (WP-528 history): kept lines on both sides, a run of
 * removals paired with the following run of additions as changed rows.
 */
export function sideBySide(before: string, after: string): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let l = 0;
  let r = 0;
  const lines = lineDiff(before, after);
  for (let i = 0; i < lines.length; ) {
    const d = lines[i] as DiffLine;
    if (d.op === ' ') {
      l += 1;
      r += 1;
      rows.push({ left: { no: l, text: d.text }, right: { no: r, text: d.text }, op: 'same' });
      i += 1;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (i < lines.length && lines[i]?.op === '-') removed.push((lines[i++] as DiffLine).text);
    while (i < lines.length && lines[i]?.op === '+') added.push((lines[i++] as DiffLine).text);
    for (let k = 0; k < Math.max(removed.length, added.length); k += 1) {
      const a = removed[k];
      const b = added[k];
      if (a !== undefined) l += 1;
      if (b !== undefined) r += 1;
      rows.push({
        left: a === undefined ? null : { no: l, text: a },
        right: b === undefined ? null : { no: r, text: b },
        op: a === undefined ? 'added' : b === undefined ? 'removed' : 'changed',
      });
    }
  }
  return rows;
}
