import { mapping } from '@spur/ports/contract';
import { describeEscapeCategory } from './harness.ts';

// REQ-SCR-015 category: memory bombs: array and object growth, typed arrays, string doubling and
// deep trees given to `add`, against memoryBytes 32 MB (REQ-SCR-003, Q-228: MAPPING_MEMORY).
// The CPU budget is the REQ-SCR-003 default, so memory, not time, ends each case.

const limits = { cpuMillis: 5_000 };

describeEscapeCategory('memory bombs', [
  {
    name: 'array growth',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const a: number[][] = [];
    for (;;) a.push(new Array(1_000_000).fill(1));`),
  },
  {
    name: 'object growth with distinct keys',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const o: Record<string, object> = {};
    for (let i = 0; ; i++) o['k' + i] = { i, s: 'v' + i };`),
  },
  {
    name: 'typed arrays and array buffers',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const keep: ArrayBuffer[] = [];
    for (;;) { keep.push(new ArrayBuffer(4 * 1024 * 1024)); new Float64Array(keep[keep.length - 1] as ArrayBuffer).fill(1); }`),
  },
  {
    name: 'a single huge typed array',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    new Uint8Array(1024 * 1024 * 1024);
    return ctx.newDoc();`),
  },
  {
    name: 'string doubling',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    let s = 'ab';
    const keep: string[] = [];
    for (;;) { s = s + s; keep.push(s); }`),
  },
  {
    name: 'a deep tree given to add',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const out = ctx.newDoc();
    let fields: any = { leaf: 'x' };
    for (let i = 0; i < 10_000_000; i++) fields = { n: fields, pad: 'p'.repeat(64) + i };
    out.add('header', fields);
    return out;`),
  },
  {
    name: 'many output records',
    expect: 'MAPPING_MEMORY',
    // Filling 32 MB with records takes about 4 s of CPU, close to the default budget on a loaded
    // runner; a larger budget keeps memory, not time, the limit this case reaches.
    limits: { cpuMillis: 20_000 },
    source: mapping(`    const out = ctx.newDoc();
    for (let i = 0; ; i++) out.add('lines').add('line', { n: String(i), item: 'ITEM-' + i });`),
  },
]);
