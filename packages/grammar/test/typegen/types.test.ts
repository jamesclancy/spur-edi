// WP-206 AC1 to AC4 and AC9, WP-527 AC1 and AC2: generated declarations type-check mappings against
// the frozen SDK.
import { describe, expect, it } from 'vitest';
import { generateMessageTypes } from '../../src/typegen/index.ts';
import { compileWith } from './compile.ts';
import { acmeJson, invoic, orders } from './grammars.ts';

const generated = generateMessageTypes([orders, acmeJson, invoic]);

const raw = (files: Record<string, string>): string => {
  const [text] = Object.values(files);
  if (text === undefined) throw new Error('file not found');
  return text;
};
const spec = raw(
  import.meta.glob('../../../../specs/sections/10-mapping-scripts.md', {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
);
const verbatim = raw(
  import.meta.glob('./fixtures/section10-example.ts', {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
);

describe('grammar typegen: typed paths (WP-206)', () => {
  it('REQ-GRM-013 WP-527 AC1 the fixture is the section 10 example copied exactly', () => {
    const example = /^## Example\n\n```ts\n([\s\S]*?)^```$/m.exec(spec)?.[1];
    expect(example).toBeDefined();
    // The fixture adds one leading comment line that names its source.
    expect(verbatim.slice(verbatim.indexOf('\n') + 1)).toBe(example);
  });

  it('REQ-GRM-013 AC1 section 10 example type-checks with strict against the sample grammars', () => {
    // SPEC-Q-234: the example as amended for Q-233, with its one `DocNode.set('line', {...})`
    // call written as `out.add('lines/line', {...})`.
    const { options, errors } = compileWith(generated, ['section10-example-q234.ts']);
    expect(options.strict).toBe(true);
    expect(errors).toEqual([]);
  });

  it('REQ-GRM-013 AC1 section 10 example type-checks against the two sample grammars alone', () => {
    const text = generateMessageTypes([orders, acmeJson]);
    expect(compileWith(text, ['section10-example-q234.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC1 the verbatim example fails only on its DocNode.set call (SPEC-Q-234)', () => {
    // Flips when Q-234 is decided: then section10-example.ts must type-check with no errors.
    const text = generateMessageTypes([orders, acmeJson]);
    const { errors } = compileWith(text, ['section10-example.ts']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/section10-example\.ts:19 TS2345 Argument of type '"line"'/);
  });

  it('REQ-GRM-013 AC2 wrong path, filtered step, field and output paths (`order`) fail type-check', () => {
    // Every @ts-expect-error line must be used; an unused one is itself an error.
    expect(compileWith(generated, ['invalid-paths.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC2 without the generated types every expectation is unused', () => {
    // Proves each @ts-expect-error line above fails only because of the generated types.
    const { errors } = compileWith('export {};\n', ['invalid-paths.ts']);
    expect(errors.length).toBe(7);
    for (const e of errors) expect(e).toContain('TS2578');
  });

  it('REQ-GRM-013 AC3 relative DocNode paths and repeated field addresses type-check', () => {
    expect(compileWith(generated, ['relative-and-repeated.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC4 a message type that is not generated keeps plain string paths', () => {
    expect(compileWith(generated, ['unregistered.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC9 generating twice gives byte-identical text, whatever the input order', () => {
    expect(generateMessageTypes([orders, acmeJson, invoic])).toBe(generated);
    expect(generateMessageTypes([invoic, acmeJson, orders])).toBe(generated);
  });
});
