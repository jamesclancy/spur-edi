// WP-535 AC3: the grammar validator ships precompiled (Ajv standalone code), so no `new Function`
// runs when it loads or validates (Q-481). This file compares it with a runtime Ajv instance built
// the way validate.ts built it before WP-535.
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import grammarSchema from '../schema/grammar.v1.json' with { type: 'json' };
import { validatorSource } from '../scripts/generate-validator.ts';
import validateGenerated from '../src/generated/grammar-validator.ts';
import { MAX_DEPTH_KEYWORD, MAX_NESTING_DEPTH, parseGrammar } from '../src/index.ts';
import { AJV_OPTIONS, URI_PATTERN } from '../src/validator-options.ts';
import { minimalBase, validGrammars } from './fixtures/valid/grammars.ts';
import { file, invalidFixtures, sampleFiles, sources, validFiles } from './load.ts';

/** The committed generated module, as text. */
const committed = file(sources, 'grammar-validator.ts');

interface Validator {
  (value: unknown): boolean;
  errors?: ErrorObject[] | null;
}

const precompiled = validateGenerated as unknown as Validator;

let sharedRuntime: Validator | undefined;

/**
 * The runtime Ajv validator, compiled once and shared. Compiling the grammar schema takes about
 * 0.1 s locally and 0.3 to 0.5 s in CI's coverage-instrumented `verify (tests)` shard; compiling
 * it once per corpus document made one test take 14 to 25 s there, against its 20 s timeout. A
 * compiled Ajv function keeps no state between calls except `errors`, which each call resets, so
 * sharing it changes nothing that the cases compare.
 */
function runtimeValidator(): Validator {
  if (sharedRuntime) return sharedRuntime;
  const ajv = new Ajv2020({ ...AJV_OPTIONS });
  ajv.addFormat('uri', { type: 'string', validate: (v: string) => URI_PATTERN.test(v) });
  sharedRuntime = ajv.compile(grammarSchema);
  return sharedRuntime;
}

function parsed(name: string, text: string): unknown {
  try {
    return name.endsWith('.json') ? JSON.parse(text) : parse(text, { uniqueKeys: true });
  } catch {
    return undefined; // syntax-error fixtures never reach the schema
  }
}

function nested(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { record: 'AAA' };
  for (let i = 0; i < depth; i++) node = { group: `G${i}`, children: [node] };
  return { ...minimalBase, structure: [node] };
}

const corpus: [string, unknown][] = [
  ...Object.entries(validGrammars),
  ...Object.entries({ ...validFiles, ...sampleFiles, ...invalidFixtures })
    .filter(([name]) => !name.endsWith('.expected.json'))
    .map(([name, text]): [string, unknown] => [name, parsed(name, text)])
    .filter(([, value]) => value !== undefined),
  ['nesting just under the cap', nested(MAX_NESTING_DEPTH / 2 - 2)],
  ['seeAlso not a uri', { ...minimalBase, seeAlso: ['not a uri', 'https://x'] }],
  ['a uri with whitespace', { ...minimalBase, seeAlso: ['https://a b'] }],
  ['not an object', 42],
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WP-535 precompiled grammar validator', () => {
  it('REQ-GRM-001 Q-481 the committed validator matches a fresh generation', () => {
    expect(committed).toBe(validatorSource());
  });

  it('REQ-GRM-001 Q-481 the regeneration check fails when the schema changes', () => {
    const changed = structuredClone(grammarSchema) as { properties: Record<string, unknown> };
    changed.properties.title = { type: 'string', maxLength: 3 };
    expect(validatorSource(changed)).not.toBe(committed);
  });

  it('REQ-GRM-001 the corpus has valid grammars, invalid fixtures and samples', () => {
    expect(corpus.length).toBeGreaterThan(40);
    const runtime = runtimeValidator();
    expect(corpus.filter(([, v]) => runtime(v)).length).toBeGreaterThan(5);
  });

  it.each(corpus)('REQ-GRM-001 Q-481 gives the same errors as runtime Ajv for %s', (_, value) => {
    const runtime = runtimeValidator();
    const expected = runtime(value);
    expect(precompiled(value)).toBe(expected);
    expect(precompiled.errors ?? null).toEqual(runtime.errors ?? null);
  });

  it('REQ-GRM-001 the nesting cap still stops a document before the schema', () => {
    let issues: { keyword: string }[] = [];
    try {
      parseGrammar(JSON.stringify(nested(MAX_NESTING_DEPTH)), 'json');
    } catch (error) {
      issues = (error as { details: { issues: { keyword: string }[] } }).details.issues;
    }
    expect(issues.map((i) => i.keyword)).toEqual([MAX_DEPTH_KEYWORD]);
  });

  it('REQ-GRM-001 Q-481 loading and validating a grammar constructs no Function from source', async () => {
    const compiled: string[] = [];
    const RealFunction = Function;
    const Spy = new Proxy(RealFunction, {
      construct(target, args: string[]) {
        if (String(args.at(-1) ?? '').trim() !== '') compiled.push(String(args.at(-1)));
        return Reflect.construct(target, args);
      },
      apply(target, self, args: string[]) {
        if (String(args.at(-1) ?? '').trim() !== '') compiled.push(String(args.at(-1)));
        return Reflect.apply(target, self, args);
      },
    });
    vi.stubGlobal('Function', Spy);
    vi.resetModules();
    const fresh = await import('../src/validate.ts');
    expect(fresh.validateGrammar(minimalBase)).toEqual(minimalBase);
    expect(() => fresh.validateGrammar({ ...minimalBase, seeAlso: ['no uri'] })).toThrow();
    expect(compiled).toEqual([]);
  });

  it('WP-722 AC4 REQ-GRM-001 the generated source builds the uri RegExp once, at module level', () => {
    const uri = `new RegExp(${JSON.stringify(URI_PATTERN.source)}`;
    const lines = committed.split('\n').filter((line) => line.includes(uri));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^const formats\d+ = /);
    expect(lines[0]).not.toMatch(/=>/);
  });

  it('WP-722 AC4 REQ-GRM-001 validating uri values constructs no RegExp', () => {
    const constructed: string[] = [];
    const Spy = new Proxy(RegExp, {
      construct(target, args: [string, string?]) {
        constructed.push(String(args[0]));
        return Reflect.construct(target, args);
      },
      apply(target, self, args: [string, string?]) {
        constructed.push(String(args[0]));
        return Reflect.apply(target, self, args);
      },
    });
    vi.stubGlobal('RegExp', Spy);
    const links = { ...minimalBase, seeAlso: ['https://a', 'urn:x:y', 'not a uri'] };
    expect(precompiled(links)).toBe(false);
    expect(precompiled.errors?.map((e) => e.instancePath)).toEqual(['/seeAlso/2']);
    expect(precompiled({ ...minimalBase, seeAlso: ['https://a', 'urn:x:y'] })).toBe(true);
    expect(constructed).toEqual([]);
  });
});
