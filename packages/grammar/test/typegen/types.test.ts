// WP-206 AC1 to AC4 and AC9: generated declarations type-check mappings against the frozen SDK.
import { describe, expect, it } from 'vitest';
import { generateMessageTypes } from '../../src/typegen/index.ts';
import { compileWith } from './compile.ts';
import { acmeJson, acmeJson10, invoic, orders } from './grammars.ts';

const generated = generateMessageTypes([orders, acmeJson10, invoic]);

describe('grammar typegen: typed paths (WP-206)', () => {
  it('REQ-GRM-013 AC1 section 10 example type-checks with strict and no errors', () => {
    const { options, errors } = compileWith(generated, ['section10-example.ts']);
    expect(options.strict).toBe(true);
    expect(errors).toEqual([]);
  });

  it('REQ-GRM-013 AC1 example adapted to the json/acme_order_v1 sample type-checks', () => {
    const text = generateMessageTypes([orders, acmeJson]);
    expect(compileWith(text, ['section10-example-sample.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC2 wrong path, filtered step, field and output path fail type-check', () => {
    // Every @ts-expect-error line must be used; an unused one is itself an error.
    expect(compileWith(generated, ['invalid-paths.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC2 without the generated types every expectation is unused', () => {
    // Proves each @ts-expect-error line above fails only because of the generated types.
    const { errors } = compileWith('export {};\n', ['invalid-paths.ts']);
    expect(errors.length).toBe(6);
    for (const e of errors) expect(e).toContain('TS2578');
  });

  it('REQ-GRM-013 AC3 relative DocNode paths and repeated field addresses type-check', () => {
    expect(compileWith(generated, ['relative-and-repeated.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC4 a message type that is not generated keeps plain string paths', () => {
    expect(compileWith(generated, ['unregistered.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC9 generating twice gives byte-identical text, whatever the input order', () => {
    expect(generateMessageTypes([orders, acmeJson10, invoic])).toBe(generated);
    expect(generateMessageTypes([invoic, acmeJson10, orders])).toBe(generated);
  });
});
