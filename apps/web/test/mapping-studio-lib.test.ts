// WP-511 pure studio logic: type loading (AC1), the documentation lookup behind the Monaco hover
// and completion providers (AC13), compile and runtime markers (AC3, AC4) and the publish diff.
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import sdk from '../src/generated/mapping-sdk.json' with { type: 'json' };
import { lineDiff } from '../src/lib/mappings/diff';
import { completionsAt, hoverAt, type StudioGrammars } from '../src/lib/mappings/docs';
import {
  type CandidateGrammar,
  codeListIds,
  codeSource,
  pickGrammar,
  resolveSide,
} from '../src/lib/mappings/grammars';
import { literalAt } from '../src/lib/mappings/literals';
import { compileErrorMarkers, scriptErrorMarker } from '../src/lib/mappings/markers';
import { MAPPING_MODEL_PATH, mappingSkeleton, studioLibs } from '../src/lib/mappings/types';
import {
  jsonOrderGrammar,
  overlayGrammar,
  packGrammar,
  SECTION_10_MAPPING,
} from './fixtures/grammars';

const side = (
  layer: unknown,
  codes?: Map<string, { entries: { code: string; meaning: string }[] }>,
) => {
  const r = resolveSide(layer as CandidateGrammar, codes ? codeSource(codes) : undefined);
  if (!r.ok) throw new Error(r.message);
  return r.side;
};

const CODES = new Map([
  [
    'edifact_3035',
    {
      entries: [
        { code: 'BY', meaning: 'Buying party' },
        { code: 'SU', meaning: 'Selling party' },
      ],
    },
  ],
]);
const grammars: StudioGrammars = { from: side(packGrammar, CODES), to: side(jsonOrderGrammar) };
const overlay: StudioGrammars = { from: side(overlayGrammar, CODES), to: grammars.to };

/** Offset of the n-th character inside `needle`'s first occurrence (default: its middle). */
function at(source: string, needle: string, inside = Math.floor(needle.length / 2)): number {
  const i = source.indexOf(needle);
  if (i < 0) throw new Error(`${needle} not in source`);
  return i + inside;
}

/** Type-checks `source` as Monaco does: the SDK and generated types as extra libs (AC1). */
function typeErrors(
  source: string,
  libs = studioLibs(sdk.indexDts, [
    ...[grammars.from, grammars.to].flatMap((g) => (g ? [g.resolved] : [])),
  ]),
) {
  const files = new Map(libs.map((l) => [l.filePath.replace('file://', ''), l.content]));
  const main = MAPPING_MODEL_PATH.replace('file://', '');
  files.set(main, source);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    noEmit: true,
    lib: ['lib.es2023.d.ts'],
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => {
    const text = files.get(name);
    return text === undefined
      ? read(name, version, ...rest)
      : ts.createSourceFile(name, text, version, true);
  };
  const exists = host.fileExists.bind(host);
  host.fileExists = (name) =>
    files.has(name) || (!name.startsWith('/node_modules/') && exists(name));
  host.readFile = (name) => files.get(name) ?? ts.sys.readFile(name);
  host.directoryExists = (dir) =>
    [...files.keys()].some((f) => f.startsWith(`${dir}/`)) || ts.sys.directoryExists(dir);
  const program = ts.createProgram(
    [main, ...[...files.keys()].filter((f) => f.endsWith('.d.ts'))],
    options,
    host,
  );
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const line =
      d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
    return `${line} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });
}

describe('WP-511 AC1 type loading', () => {
  it('REQ-GRM-013 the section 10 example type-checks against the SDK and generated types', () => {
    expect(typeErrors(SECTION_10_MAPPING)).toEqual([]);
  });

  it('REQ-GRM-013 a wrong path and a wrong field are type errors', () => {
    const wrong = SECTION_10_MAPPING.replace("inn.all('SG25/LIN')", "inn.all('SG25/NOPE')").replace(
      "lin.get('C212.7140')",
      "lin.get('C999.9999')",
    );
    const errors = typeErrors(wrong);
    expect(errors.some((e) => e.includes('TS2345') && e.includes('SG25/NOPE'))).toBe(true);
    expect(errors.some((e) => e.includes('TS2345') && e.includes('C999.9999'))).toBe(true);
  });

  it('REQ-GRM-013 a wrong output path of the to grammar is a type error', () => {
    const wrong = SECTION_10_MAPPING.replace("out.set('header'", "out.set('heading'");
    expect(typeErrors(wrong).some((e) => e.includes('TS2345') && e.includes('"heading"'))).toBe(
      true,
    );
  });

  it('REQ-GRM-013 without grammars only the SDK loads and paths stay plain strings', () => {
    const libs = studioLibs(sdk.indexDts, []);
    expect(libs.map((l) => l.filePath)).not.toContain('file:///spur-generated/message-types.d.ts');
    expect(typeErrors(SECTION_10_MAPPING.replace('SG25/LIN', 'ANY/PATH'), libs)).toEqual([]);
  });

  it('REQ-GRM-013 the skeleton for a new mapping type-checks', () => {
    const skeleton = mappingSkeleton(
      { editype: 'edifact', messageType: 'ORDERS_D96A' },
      { editype: 'json', messageType: 'acme_order_v1' },
    );
    expect(typeErrors(skeleton)).toEqual([]);
  });
});

describe('WP-511 AC13 literals and receivers (Q-230)', () => {
  const src = SECTION_10_MAPPING;

  it('REQ-GRM-018 a Doc path literal of the input belongs to the from side', () => {
    expect(literalAt(src, at(src, "'SG25/LIN'"))).toMatchObject({
      kind: 'path',
      side: 'from',
      text: 'SG25/LIN',
    });
  });

  it('REQ-GRM-018 a node field literal carries the record path of its receiver', () => {
    expect(literalAt(src, at(src, "lin.get('1082')", 10))).toMatchObject({
      kind: 'field',
      side: 'from',
      text: '1082',
      recordPath: 'SG25/LIN',
    });
    expect(literalAt(src, at(src, "qty.get('C186.6060')", 10))).toMatchObject({
      kind: 'field',
      recordPath: 'QTY[C186.6063=21]',
    });
  });

  it('REQ-GRM-018 the second argument of value() is a field of the first argument', () => {
    expect(literalAt(src, at(src, "'C507.2380'"))).toMatchObject({
      kind: 'field',
      side: 'from',
      recordPath: 'DTM[C507.2005=137]',
    });
  });

  it('REQ-GRM-018 literals of ctx.newDoc() and its call chains belong to the to side', () => {
    expect(literalAt(src, at(src, "'header'"))).toMatchObject({ kind: 'path', side: 'to' });
    expect(literalAt(src, at(src, "add('line'", 6))).toMatchObject({
      kind: 'path',
      side: 'to',
      text: 'line',
    });
  });

  it('REQ-GRM-018 strings outside Doc and DocNode calls are ignored', () => {
    expect(literalAt(src, at(src, "'NO_ORDER_QTY'"))).toBeNull();
    expect(literalAt(src, at(src, "'@spur/mapping-sdk'"))).toBeNull();
    expect(literalAt(src, at(src, 'defineMapping({'))).toBeNull();
  });
});

describe('WP-511 AC13 hover and completion content (Q-230)', () => {
  const src = SECTION_10_MAPPING;

  it("REQ-GRM-018 hover on inn.one('SG25/LIN') shows title, usage, description and example", () => {
    const hover = hoverAt(
      src.replace("inn.all('SG25/LIN')", "inn.one('SG25/LIN')"),
      at(src, "'SG25/LIN'"),
      grammars,
    );
    const text = hover?.contents.join('\n') ?? '';
    expect(text).toContain('Order line');
    expect(text).toContain('Usage: required');
    expect(text).toContain('Identifies one order line.');
    expect(text).toContain("Example: `LIN+1++4000862141404:EN'`");
    expect(text).toContain('Layer: Base pack ORDERS\\_D96A v1');
  });

  it("REQ-GRM-018 hover on lin.get('1082') shows the field documentation", () => {
    const text = hoverAt(src, at(src, "lin.get('1082')", 10), grammars)?.contents.join('\n') ?? '';
    expect(text).toContain('**LIN 1082** Order line position');
    expect(text).toContain('Usage: required');
    expect(text).toContain('Example: `1`');
  });

  it('REQ-GRM-016 hover on a coded field lists its code meanings', () => {
    const code = "const nad = inn.one('SG2/NAD');\nnad?.get('3035');";
    const source = `map(inn, ctx) {\n${code}\n}`;
    const text = hoverAt(source, at(source, "'3035'"), grammars)?.contents.join('\n') ?? '';
    expect(text).toContain('Codes (edifact\\_3035):');
    expect(text).toContain('- `BY` Buying party');
    expect(text).toContain('- `SU` Selling party');
  });

  it('REQ-GRM-017 hover shows the layer of an overlay note', () => {
    const source = "map(inn, ctx) {\n  inn.one('UNS');\n}";
    const text = hoverAt(source, at(source, "'UNS'"), overlay)?.contents.join('\n') ?? '';
    expect(text).toContain('Notes (Overlay ORDERS\\_GLOBEX v2): Globex always sends S.');
  });

  it('REQ-GRM-018 a literal of the to document is answered from the to grammar', () => {
    const text = hoverAt(src, at(src, "'header'"), grammars)?.contents.join('\n') ?? '';
    expect(text).toContain('Order header');
    expect(text).not.toContain('Order line');
  });

  it("REQ-GRM-018 completion in inn.all('SG25/') lists the next steps with titles", () => {
    const source = "map(inn, ctx) {\n  inn.all('SG25/');\n}";
    const items = completionsAt(source, at(source, "'SG25/'", 6), grammars);
    expect(items.map((i) => i.label)).toEqual(['LIN', 'QTY']);
    expect(items[0]).toMatchObject({ detail: 'record · Order line', insertText: 'LIN' });
    expect(items[0]?.documentation).toContain('Identifies one order line');
    const start = source.indexOf("SG25/'") + 5;
    expect(items[0]).toMatchObject({ start, end: start });
  });

  // WP-528 AC7: field literals now complete with the record's fields.
  it('REQ-GRM-018 completion filters by the partial step, and for fields by the typed prefix', () => {
    const source =
      "map(inn, ctx) {\n  inn.all('SG2');\n  for (const l of inn.all('SG25/LIN')) l.get('10');\n}";
    expect(completionsAt(source, at(source, "'SG2'", 4), grammars).map((i) => i.label)).toEqual([
      'SG2',
      'SG25',
    ]);
    expect(completionsAt(source, at(source, "'10'", 3), grammars).map((i) => i.label)).toEqual([
      '1082',
    ]);
  });

  it('REQ-GRM-018 unknown paths and missing grammars give no hover', () => {
    const source = "map(inn, ctx) {\n  inn.one('NOPE');\n}";
    expect(hoverAt(source, at(source, "'NOPE'"), grammars)).toBeNull();
    expect(hoverAt(src, at(src, "'SG25/LIN'"), {})).toBeNull();
  });
});

describe('WP-511 grammar selection', () => {
  it('REQ-GRM-013 picks the exact message type, published and tenant-owned first', () => {
    const g = (over: Partial<CandidateGrammar>) =>
      ({
        id: 'x',
        messageType: 'ORDERS_D96A',
        version: 1,
        shared: true,
        status: 'PUBLISHED',
        body: {},
        ...over,
      }) as CandidateGrammar;
    const pick = pickGrammar(
      [
        g({ id: 'other', messageType: 'ORDERS_D96A_X' }),
        g({ id: 'draft', shared: false, status: 'DRAFT', version: 3 }),
        g({ id: 'pack' }),
        g({ id: 'own', shared: false, version: 2 }),
      ],
      'ORDERS_D96A',
    );
    expect(pick?.id).toBe('own');
    expect(pickGrammar([g({ status: 'RETIRED' })], 'ORDERS_D96A')).toBeNull();
  });

  it('REQ-GRM-016 lists the code lists the chain names', () => {
    expect(codeListIds(overlayGrammar as CandidateGrammar)).toContain('edifact_3035');
  });
});

describe('WP-511 AC3 AC4 markers', () => {
  const source = 'line one\nline two is longer\nline three';

  it('REQ-SCR-001 a compile UserError with line and column in field becomes a marker there', () => {
    expect(
      compileErrorMarkers(source, [
        {
          field: ['input', 'source', '2', '6'],
          code: 'MAPPING_ERROR',
          message: 'Unexpected token',
        },
      ]),
    ).toEqual([
      {
        startLine: 2,
        startColumn: 6,
        endLine: 2,
        endColumn: 19,
        path: '',
        message: 'MAPPING_ERROR: Unexpected token',
      },
    ]);
  });

  it('REQ-SCR-001 a position in the message is used when field has none', () => {
    const [m] = compileErrorMarkers(source, [
      {
        field: ['input', 'source'],
        code: 'MAPPING_ERROR',
        message: 'mapping.ts:3:2: Import not allowed',
      },
    ]);
    expect(m).toMatchObject({ startLine: 3, startColumn: 2 });
  });

  it('REQ-SCR-001 an error without a position, or past the end, stays inside the source', () => {
    expect(
      compileErrorMarkers(source, [{ field: null, code: 'X', message: 'm' }])[0],
    ).toMatchObject({ startLine: 1, startColumn: 1 });
    expect(
      compileErrorMarkers(source, [{ field: ['source', '99', '99'], code: 'X', message: 'm' }])[0],
    ).toMatchObject({ startLine: 3, startColumn: 11 });
  });

  it('REQ-SCR-008 a ScriptError marks its TypeScript line and column', () => {
    expect(
      scriptErrorMarker(source, { code: 'MAPPING_ERROR', message: 'boom', line: 2, column: 3 }),
    ).toMatchObject({
      startLine: 2,
      startColumn: 3,
      message: 'MAPPING_ERROR: boom',
    });
    expect(
      scriptErrorMarker(source, { code: 'MAPPING_TIMEOUT', message: 'slow', line: null }),
    ).toBeNull();
  });
});

describe('WP-511 AC5 publish diff', () => {
  it('REQ-SCR-011 the diff keeps, removes and adds lines in order', () => {
    expect(lineDiff('a\nb\nc', 'a\nc\nd')).toEqual([
      { op: ' ', text: 'a' },
      { op: '-', text: 'b' },
      { op: ' ', text: 'c' },
      { op: '+', text: 'd' },
    ]);
    expect(lineDiff('', 'x')).toEqual([{ op: '+', text: 'x' }]);
  });
});
