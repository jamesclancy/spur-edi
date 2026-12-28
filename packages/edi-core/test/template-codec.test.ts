// WP-706: the write-only `template` codec (Q-744): AC3 charset, AC4 refusal to read, AC5
// performance, and the caps a hostile tree or template meets (output bytes, work).
import { isSpurError } from '@spur/domain';
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseTemplate,
} from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  compiledTemplate,
  createCodecRegistry,
  estimateTemplateBytes,
  MAX_TEMPLATE_OUTPUT_BYTES,
  MAX_TEMPLATE_WORK,
  type Node,
  parseDocument,
  parseFieldAddress,
  parsePath,
  serializeDocument,
  TEMPLATE_CACHE_LIMIT,
  TEMPLATE_CACHE_MAX_BYTES,
  TemplateCache,
  templateCache,
  templateCodec,
  writeTemplate,
} from '../src/index.ts';

const registry = createCodecRegistry();

function letter(template: string, charset = 'UTF-8'): EffectiveGrammar {
  const doc: GrammarDocument = {
    grammar: 1,
    editype: 'template',
    messageType: 'zz_letter_v1',
    version: 1,
    syntax: { charset, template },
    structure: [{ record: 'A', max: 99_999 }],
    records: { A: { fields: [{ id: 'v', type: 'AN', max: 99_999 }] } },
  };
  return loadGrammar('template/zz_letter_v1@1', grammarSource([doc]), new GrammarCache()).compiled;
}

const tree = (children: Node[]): Node => ({ rec: 'zz_letter_v1', f: {}, c: children });
const many = (n: number, f: Node['f'] = {}): Node =>
  tree(Array.from({ length: n }, () => ({ rec: 'A', f })));
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function errorOf(run: () => unknown): { code: string; message: string; details?: unknown } {
  try {
    run();
  } catch (error) {
    if (isSpurError(error)) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('WP-706 template codec', () => {
  it('WP-706 renders values, each and if relative to the current node', () => {
    const grammar = letter('{{A/v}}:{{#each A}}[{{v}}{{#if w}}+{{w}}{{/if}}]{{/each}}{{B/v}}.');
    const out = templateCodec.write(
      tree([
        { rec: 'A', f: { v: '1', w: 'x' } },
        { rec: 'A', f: { v: '2' } },
      ]),
      grammar,
    );
    expect(text(out.bytes)).toBe('1:[1+x][2].');
    expect(out.issues).toEqual([]);
  });

  it('WP-706 AC3 REQ-GRM-009 a value outside syntax.charset is a FIELD_INVALID error on write', () => {
    const grammar = letter('<{{#each A}}{{v}};{{/each}}>', 'ASCII');
    const out = templateCodec.write(
      tree([
        { rec: 'A', f: { v: 'ok' } },
        { rec: 'A', f: { v: 'café' } },
      ]),
      grammar,
    );
    expect(out.issues).toEqual([
      expect.objectContaining({
        code: 'FIELD_INVALID',
        severity: 'error',
        recordId: 'A',
        field: 'v',
      }),
    ]);
    // The value is left out, never written in a substitute character, and never quoted.
    expect(text(out.bytes)).toBe('<ok;;>');
    expect(out.issues[0]?.message).not.toContain('café');
    expect(out.issues[0]?.message).toContain('ASCII');
  });

  it('WP-706 AC3 serializeDocument reports the charset error with the field validator issues', () => {
    const grammar = letter('{{A/v}}', 'ASCII');
    const out = serializeDocument(tree([{ rec: 'A', f: { v: 'é' } }]), grammar, { registry });
    expect(out.issues.map((i) => i.code)).toEqual(['FIELD_INVALID']);
  });

  it('WP-706 AC4 Q-744 tokenize and parseDocument (as parseSample uses) answer CONFIG_INVALID', () => {
    const grammar = letter('{{A/v}}');
    const input = new TextEncoder().encode('1');
    expect(registry.get('template')).toBe(templateCodec);
    expect(errorOf(() => templateCodec.tokenize(input, grammar)).code).toBe('CONFIG_INVALID');
    expect(errorOf(() => parseDocument(input, grammar, { registry })).code).toBe('CONFIG_INVALID');
  });

  it('WP-706 AC5 a 64 KiB template rendering 10,000 repeated nodes takes under 1 second', () => {
    const body = '{{#each A}}{{v}}|{{#if v}}y{{/if}}\n{{/each}}';
    const filler = 'x'.repeat(65_536 - body.length);
    const template = `${filler}${body}`;
    expect(template.length).toBe(65_536);
    const grammar = letter(template);
    const input = many(10_000, { v: 'V' });
    const start = performance.now();
    const out = templateCodec.write(input, grammar);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(out.bytes.length).toBe(filler.length + 10_000 * 'V|y\n'.length);
  });

  it(`WP-706 the output is capped at ${MAX_TEMPLATE_OUTPUT_BYTES} bytes: a template body repeated per node`, () => {
    // 60,000 bytes of body for each of 300 nodes is 18,000,000 bytes from a 60 KB template.
    const grammar = letter(`{{#each A}}${'x'.repeat(60_000)}{{/each}}`);
    const error = errorOf(() => templateCodec.write(many(300), grammar));
    expect(error.code).toBe('SERIALIZE_INVALID');
    expect(error.message).toContain(String(MAX_TEMPLATE_OUTPUT_BYTES));
    // Just under the cap renders.
    expect(templateCodec.write(many(279), grammar).bytes.length).toBe(279 * 60_000);
  });

  it('WP-706 the output cap counts UTF-8 bytes, not characters: € is 3 bytes', () => {
    // 6,000,000 characters (under the cap as characters) are 18,000,000 bytes in UTF-8.
    const grammar = letter(`{{#each A}}${'€'.repeat(20_000)}{{/each}}`);
    expect(errorOf(() => templateCodec.write(many(300), grammar)).code).toBe('SERIALIZE_INVALID');
    // Values count too: 3 bytes each.
    const values = letter('{{#each A}}{{v}}{{/each}}');
    const input = many(300, { v: '€'.repeat(20_000) });
    expect(errorOf(() => templateCodec.write(input, values)).code).toBe('SERIALIZE_INVALID');
  });

  it('WP-706 the output cap counts bytes in the target charset: UTF-32 spends 4 per character', () => {
    // 4,500,000 characters are 18,000,000 bytes in UNOY (UCS-4).
    const grammar = letter(`{{#each A}}${'x'.repeat(15_000)}{{/each}}`, 'UNOY');
    const error = errorOf(() => templateCodec.write(many(300), grammar));
    expect(error.code).toBe('SERIALIZE_INVALID');
    expect(error.message).toContain('UNOY');
    // The same render in UTF-8 is 4,500,000 bytes and passes.
    const utf8 = letter(`{{#each A}}${'x'.repeat(15_000)}{{/each}}`);
    expect(templateCodec.write(many(300), utf8).bytes.length).toBe(4_500_000);
  });

  it(`WP-706 path selection is capped at ${MAX_TEMPLATE_WORK} units of work`, () => {
    // Each of 2,100 tags scans 10,000 children and matches nothing: no output, 21,000,000 units.
    const grammar = letter('{{B/v}}'.repeat(2_100));
    const start = performance.now();
    const error = errorOf(() => templateCodec.write(many(10_000), grammar));
    expect(error.code).toBe('SERIALIZE_INVALID');
    expect(performance.now() - start).toBeLessThan(5000);
    // The same template over 1,000 children (2,100,000 units) renders, empty.
    expect(templateCodec.write(many(1_000), grammar).bytes.length).toBe(0);
  });

  it('WP-706 limit errors and issues carry no tree values', () => {
    const secret = 'SECRET-PAYLOAD';
    const grammar = letter('{{#each A}}{{v}}{{/each}}');
    const error = errorOf(() =>
      writeTemplate(many(10, { v: secret }), grammar, { maxOutputBytes: 20 }),
    );
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain(secret);
    const work = errorOf(() => writeTemplate(many(10, { v: secret }), grammar, { maxWork: 5 }));
    expect(JSON.stringify({ m: work.message, d: work.details })).not.toContain(secret);
  });

  it('WP-706 every filter check is charged to the work cap', () => {
    // The reviewer's probe at a tenth of the scale, against a tenth of the budget: 118 tags of 100
    // filters each (about 60 KB, 11,800 filters) over 500 nodes that all pass. That is 5,900,000
    // filter checks but only 59,000 children looked at, and no tag writes anything.
    const tag = `{{A${'[v=x]'.repeat(100)}/w}}`;
    const grammar = letter(tag.repeat(118));
    const maxWork = MAX_TEMPLATE_WORK / 10;
    const start = performance.now();
    const error = errorOf(() => writeTemplate(many(500, { v: 'x' }), grammar, { maxWork }));
    expect(error.code).toBe('SERIALIZE_INVALID');
    expect(error.message).toContain(String(maxWork));
    // About 0.1 s alone; coverage instrumentation of the selection loop and a loaded machine
    // slow it many times, so the bound is loose. Without the fix it does not throw at all.
    expect(performance.now() - start).toBeLessThan(15_000);
    // Fewer nodes stay inside the budget: 50 nodes are 590,000 filter checks.
    expect(writeTemplate(many(50, { v: 'x' }), grammar, { maxWork }).bytes.length).toBe(0);
  });

  it('WP-706 a value is charged to the work cap by its length, even when it is not written', () => {
    // 2,000 tags each read a 20,000-character value outside ASCII: 40,000,000 characters checked.
    const grammar = letter('{{A/v}}'.repeat(2_000), 'ASCII');
    const error = errorOf(() => templateCodec.write(many(1, { v: 'é'.repeat(20_000) }), grammar));
    expect(error.code).toBe('SERIALIZE_INVALID');
  });

  it(`WP-706 REQ-GRM-003 the template cache holds at most ${TEMPLATE_CACHE_MAX_BYTES} estimated bytes`, () => {
    // A 64 KiB template of deep value paths parses to megabytes; 256 of them must not all stay.
    const hostile = '{{A/B/C/D/E/F/G/H/i}}'.repeat(3_120);
    const doc = letter('{{A/v}}').grammar;
    const grammarOf = (i: number) => ({
      checksum: `hostile-${i}`,
      grammar: { ...doc, syntax: { template: `${hostile}${i}` } },
    });
    expect(estimateTemplateBytes(compiledTemplate(grammarOf(0)))).toBeGreaterThan(1024 * 1024);
    for (let i = 1; i < TEMPLATE_CACHE_LIMIT; i++) compiledTemplate(grammarOf(i));
    expect(templateCache.bytes).toBeLessThanOrEqual(TEMPLATE_CACHE_MAX_BYTES);
    expect(templateCache.size).toBeLessThan(TEMPLATE_CACHE_LIMIT);
    // The newest entry is kept, the oldest evicted.
    const newest = grammarOf(TEMPLATE_CACHE_LIMIT - 1);
    expect(compiledTemplate(newest)).toBe(compiledTemplate(newest));
  });

  it('WP-706 TemplateCache evicts the least recently used entry by count and by bytes', () => {
    const parse = (text: string) => () => {
      const parsed = parseTemplate(text);
      if (!parsed.ok) throw new Error('bad template');
      return parsed.template;
    };
    const byCount = new TemplateCache(2, 1_000_000);
    const a = byCount.getOrCreate('a', parse('a'));
    byCount.getOrCreate('b', parse('b'));
    expect(byCount.getOrCreate('a', parse('x'))).toBe(a); // a is now the most recent
    byCount.getOrCreate('c', parse('c'));
    expect(byCount.size).toBe(2);
    expect(byCount.getOrCreate('a', parse('x'))).toBe(a);
    expect(byCount.getOrCreate('b', parse('b2')).parts).toEqual([{ kind: 'text', text: 'b2' }]);
    // By bytes: each entry here is estimated at a few hundred bytes.
    const one = estimateTemplateBytes(parse('{{A/v}}')());
    const byBytes = new TemplateCache(100, one * 2);
    for (const key of ['1', '2', '3']) byBytes.getOrCreate(key, parse('{{A/v}}'));
    expect([byBytes.size, byBytes.bytes]).toEqual([2, one * 2]);
    // A template larger than the whole budget is returned but not kept.
    const tiny = new TemplateCache(100, 10);
    tiny.getOrCreate('big', parse('{{A/v}}'));
    expect([tiny.size, tiny.bytes]).toEqual([0, 0]);
  });

  it('WP-706 REQ-GRM-003 the template is parsed once per grammar checksum', () => {
    const grammar = letter('{{A/v}} cached');
    const first = compiledTemplate(grammar);
    expect(compiledTemplate({ ...grammar })).toBe(first);
    expect(compiledTemplate(letter('{{A/v}} other'))).not.toBe(first);
  });

  it('WP-706 a grammar that skipped validation fails with GRAMMAR_INVALID, not a render', () => {
    const broken = letter('{{A/v}}');
    const bad = {
      checksum: 'unvalidated-1',
      grammar: { ...broken.grammar, syntax: { template: '{{#if' } },
    };
    expect(errorOf(() => templateCodec.write(tree([]), bad)).code).toBe('GRAMMAR_INVALID');
    const none = { checksum: 'unvalidated-2', grammar: { ...broken.grammar, syntax: {} } };
    expect(errorOf(() => templateCodec.write(tree([]), none)).code).toBe('GRAMMAR_INVALID');
  });

  it('WP-706 the template parser reads section 9 paths as edi-core parsePath does', () => {
    const paths = [
      'A',
      'SG25/LIN[1082=10]/QTY[C186.6063=21]',
      "DTM[C507.2005='a]b']",
      'SG2[last]/NAD',
      'B[x!=y][2]',
    ];
    for (const path of paths) {
      const parsed = parseTemplate(`{{#each ${path}}}{{/each}}`);
      expect(parsed.ok && parsed.template.parts[0]).toMatchObject({ path: parsePath(path) });
    }
    for (const address of ['1004', 'C002.1001', 'C516[2].5025', '1004[2]']) {
      const parsed = parseTemplate(`{{G/${address}}}`);
      expect(parsed.ok && parsed.template.parts[0]).toMatchObject({
        field: parseFieldAddress(address),
      });
    }
    for (const bad of ['A[0]', 'A[1][2]', 'A[x=]', 'A[=x]', '__proto__', 'A//B', 'A[x=1']) {
      expect(() => parsePath(bad)).toThrow();
      expect(parseTemplate(`{{#each ${bad}}}{{/each}}`).ok).toBe(false);
    }
  });
});
