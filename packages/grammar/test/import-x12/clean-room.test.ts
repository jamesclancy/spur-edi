import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  importX12Definition,
  validateGrammar,
  X12_ELEMENT_TYPES,
  X12_ENVELOPE_SEGMENTS,
} from '../../src/index.ts';
import { docText, fixtures } from './helpers.ts';

// Every invented segment id that a template fixture or the template documentation may use. A new
// fixture adds its ids here, where a reviewer sees them. All start with Z and are fictional.
const INVENTED = new Set([
  'ZAA',
  'ZAB',
  'ZHD',
  'ZIH',
  'ZIL',
  'ZIS',
  'ZIT',
  'ZNT',
  'ZPK',
  'ZRF',
  'ZTT',
  'ZDA',
  'ZDL',
  'ZDS',
  'ZQQ',
  'ZQR',
]);
const ALLOWED = new Set<string>([...X12_ENVELOPE_SEGMENTS, ...INVENTED]);
// The X12 codec's segment tag rule, as in the WP-109 AC8 scan.
const TAG = /^[A-Z0-9]{2,3}$/;

/** Segment ids in an X12 example string: the first element of each `~`-terminated segment. */
function exampleIds(text: string): string[] {
  return text
    .split('~')
    .map((s) => s.trim().split('*')[0] as string)
    .filter((id) => TAG.test(id));
}

/** Every segment id a template names: segment keys, structure entries and X12 examples. */
function templateIds(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) templateIds(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const [key, member] of Object.entries(value)) {
      if (key === 'segments' && member !== null && typeof member === 'object') {
        out.push(...Object.keys(member));
      }
      if (key === 'segment' && typeof member === 'string') out.push(member);
      if (key === 'example' && typeof member === 'string' && member.includes('~')) {
        out.push(...exampleIds(member));
      }
      templateIds(member, out);
    }
  }
  return out;
}

/** The JSON code blocks of the template documentation that hold a template. */
function docTemplates(): unknown[] {
  return [...docText().matchAll(/```json\n([\s\S]*?)```/g)]
    .map((m) => JSON.parse(m[1] as string) as unknown)
    .filter((v) => typeof v === 'object' && v !== null && 'templateVersion' in v);
}

describe('WP-114 AC10 clean room', () => {
  it('AC10 REQ-GRM-012 ADR-012 every template fixture uses envelope or invented segment ids only', () => {
    const all = [...fixtures('valid-'), ...fixtures('invalid-')];
    expect(all.length).toBeGreaterThanOrEqual(9);
    for (const { name, template } of all) {
      const foreign = templateIds(template).filter((id) => TAG.test(id) && !ALLOWED.has(id));
      expect(foreign, name).toEqual([]);
    }
  });

  it('AC10 REQ-GRM-012 ADR-012 the documented example uses invented segment ids and imports', () => {
    const docs = docTemplates();
    expect(docs.length).toBeGreaterThanOrEqual(1);
    for (const template of docs) {
      const ids = templateIds(template);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.filter((id) => !ALLOWED.has(id))).toEqual([]);
      expect(() => importX12Definition(template)).not.toThrow();
    }
    // X12 examples in the prose and in non-template blocks follow the same rule.
    const prose = [...docText().matchAll(/`([^`\n]*~[^`\n]*)`/g)].flatMap((m) =>
      exampleIds(m[1] as string),
    );
    expect(prose.filter((id) => !ALLOWED.has(id))).toEqual([]);
  });

  it('AC10 the documentation states that customers supply definitions and Spur ships none', () => {
    const text = docText();
    expect(text).toMatch(/customers supply their own/i);
    expect(text).toMatch(/Spur ships no/i);
    expect(text).toMatch(/nothing in the example\s+comes from an ASC X12 guide/i);
  });
});

// Generated templates: invented ids (Z plus two letters), bounded size.
const segmentIdArb = fc
  .tuple(
    fc.constantFrom(...'ABCDEFGHJKLMNOPQRSUVWXY'),
    fc.constantFrom(...'ABCDEFGHJKLMNOPQRSUVWXY'),
  )
  .map(([a, b]) => `Z${a}${b}`);

const elementArb = fc.oneof(
  fc.record({
    type: fc.constantFrom(...X12_ELEMENT_TYPES),
    req: fc.option(fc.boolean(), { nil: undefined }),
    max: fc.option(fc.integer({ min: 1, max: 80 }), { nil: undefined }),
    repeat: fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
  }),
  fc.record({
    composite: fc.array(fc.record({ type: fc.constantFrom(...X12_ELEMENT_TYPES) }), {
      minLength: 1,
      maxLength: 3,
    }),
  }),
);

const templateArb = fc
  .uniqueArray(segmentIdArb, { minLength: 1, maxLength: 6 })
  .chain((ids) =>
    fc.record({
      ids: fc.constant(ids),
      elements: fc.array(fc.array(elementArb, { minLength: 1, maxLength: 4 }), {
        minLength: ids.length,
        maxLength: ids.length,
      }),
      loops: fc.array(fc.boolean(), { minLength: ids.length, maxLength: ids.length }),
    }),
  )
  .map(({ ids, elements, loops }) => {
    const clean = (v: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined));
    const segments = Object.fromEntries(
      ids.map((id, i) => [
        id,
        {
          elements: (elements[i] ?? []).map((e, j) => {
            const elementId = `${id}${String(j + 1).padStart(2, '0')}`;
            if ('composite' in e) {
              return {
                id: elementId,
                composite: e.composite.map((s, k) => ({ id: `${elementId}-${k + 1}`, ...s })),
              };
            }
            return { id: elementId, ...clean(e) };
          }),
        },
      ]),
    );
    const structure = ids.map((id, i) =>
      loops[i]
        ? { loop: `${id}_LOOP`, max: 9, children: [{ segment: id, min: 1 }] }
        : { segment: id },
    );
    return {
      templateVersion: 1,
      transactionSet: 'ZZ6',
      messageType: 'ZZ_DEMO_GENERATED',
      version: 1,
      x12Version: '00501',
      structure,
      segments,
    };
  });

describe('WP-114 property', () => {
  it('REQ-GRM-001 a generated valid template always imports to a grammar that passes validateGrammar', () => {
    fc.assert(
      fc.property(templateArb, (template) => {
        const { grammar } = importX12Definition(template);
        expect(validateGrammar(structuredClone(grammar))).toEqual(grammar);
      }),
      { numRuns: 200 },
    );
  });
});
