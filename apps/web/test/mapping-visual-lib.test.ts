// WP-835 studio integration (REQ-WEB-015): the parse results the Visual tab shows (AC3), the one
// draft a canvas edit prints into (AC1, AC2), the worker's request handler and its client (Q-970),
// and which clicks leave the studio with unsaved changes (deliverable 2).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MappingGraph } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fieldRequest, graphToCanvas, scopeOptions } from '../src/lib/mappings/canvas';
import { planWrite } from '../src/lib/mappings/canvas-write';
import { handleParse } from '../src/lib/mappings/parse-handler';
import { createParser } from '../src/lib/mappings/parser-client';
import { leavesPage } from '../src/lib/mappings/unsaved';
import {
  applyCanvasEdit,
  type Parsed,
  synced,
  toParsed,
  unavailableText,
} from '../src/lib/mappings/visual';
import { sampleMapping } from './fixtures/section-10-sample';

const SAMPLE = sampleMapping('edifact-orders-to-json');
const SAMPLES = [
  'edifact-orders-to-json',
  'csv-orders-to-edifact',
  'orders-skip-and-fail',
  'x12-demo-to-xml',
];

const parsed = (source: string): MappingGraph => {
  const r = handleParse({ id: 1, source }, parseMapping).result;
  if (!r.ok) throw new Error(r.reason);
  return r.graph;
};

/** Adds a top-level write of BGM 1004 to `header/note`, as the canvas's form would. */
const addNote = (graph: MappingGraph, field: string): MappingGraph => {
  const scope = scopeOptions(graphToCanvas(graph))[0]?.scope ?? [];
  const request = fieldRequest(
    graph,
    scope,
    { path: 'BGM', field: '1004' },
    { path: 'header', field },
  );
  const r = planWrite(graph, request);
  if (r.kind !== 'mapping') throw new Error(`not written: ${JSON.stringify(r)}`);
  return r;
};

describe('WP-835 AC3 parse results', () => {
  it('WP-835 AC3 REQ-WEB-015 a syntax error is a failure with its reason, line and column', () => {
    const source = SAMPLE.replace('map(inn, ctx) {', 'map(inn, ctx) {\n    const = ;');
    const r = handleParse({ id: 7, source }, parseMapping);
    expect(r.id).toBe(7);
    expect(r.result.ok).toBe(false);
    if (r.result.ok) return;
    expect(r.result.reason).toMatch(/^syntax error: /);
    expect(r.result.line).toBe(source.split('\n').findIndex((l) => l.includes('const = ;')) + 1);
    expect(r.result.column).toBeGreaterThan(0);
    expect(unavailableText(r.result)).toMatch(
      /^The Visual tab is unavailable: syntax error: .+ \(line \d+, column \d+\)\. The Code tab still works\.$/,
    );
  });

  it('WP-835 AC3 a script that is not one defineMapping export says so, without a position', () => {
    const r = toParsed('const a = 1;', { kind: 'failure', reason: 'not a mapping' });
    expect(r).toEqual({ ok: false, reason: 'not a mapping' });
    expect(unavailableText(r as Extract<Parsed, { ok: false }>)).toBe(
      'The Visual tab is unavailable: not a mapping. The Code tab still works.',
    );
  });

  it('WP-835 AC3 a parser crash or a malformed request is a failure, never a throw', () => {
    expect(handleParse({ id: 'x' }, parseMapping).result).toEqual({
      ok: false,
      reason: 'the parser received an invalid request',
    });
    expect(
      handleParse({ id: 3, source: SAMPLE }, () => {
        throw new Error('boom');
      }),
    ).toEqual({ id: 3, result: { ok: false, reason: 'the parser failed on this script' } });
  });
});

describe('WP-835 AC1 AC2 one draft', () => {
  it('WP-835 AC2 REQ-WEB-015 every WP-207 sample opens with its text unchanged', () => {
    for (const name of SAMPLES) {
      const source = sampleMapping(name);
      expect(synced(source, parsed(source)).text, name).toBe(source);
    }
  });

  it('WP-835 AC1 a canvas edit prints into the draft, keeping every untouched line', () => {
    const start = synced(SAMPLE, parsed(SAMPLE));
    const once = applyCanvasEdit(start, addNote(start.graph, 'note'));
    expect(once.original).toBe(SAMPLE);
    expect(once.text).toContain("note: inn.value('BGM', '1004')");
    // A second edit before any re-parse still copies the untouched steps byte for byte.
    const twice = applyCanvasEdit(once, addNote(once.graph, 'memo'));
    expect(twice.text).toContain("note: inn.value('BGM', '1004')");
    expect(twice.text).toContain("memo: inn.value('BGM', '1004')");
    // Only the edited step (the header object) is reprinted; every other line is the author's.
    const header = /^ {4}out\.set\('header', \{\n[\s\S]*?^ {4}\}\);\n/m;
    const lost = SAMPLE.replace(header, '')
      .split('\n')
      .filter((l) => !twice.text.split('\n').includes(l));
    expect(lost).toEqual([]);
  });
});

/** A Worker stand-in that runs the request handler, as parse.worker.ts does. */
class FakeWorker {
  static made: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  terminated = false;
  url: string;
  constructor(url: URL | string) {
    this.url = String(url);
    FakeWorker.made.push(this);
  }
  postMessage(data: unknown) {
    queueMicrotask(() => this.onmessage?.({ data: handleParse(data, parseMapping) }));
  }
  terminate() {
    this.terminated = true;
  }
}

describe('WP-835 AC5 the parser client (Q-970)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeWorker.made = [];
  });

  it('WP-835 AC5 Q-970 the worker starts on the first parse, not when the client is made', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const parser = createParser();
    expect(FakeWorker.made).toHaveLength(0);
    const [a, b] = await Promise.all([parser.parse(SAMPLE), parser.parse('nope(')]);
    expect(FakeWorker.made).toHaveLength(1);
    expect(FakeWorker.made[0]?.url).toContain('parse.worker');
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    parser.dispose();
    expect(FakeWorker.made[0]?.terminated).toBe(true);
  });

  it('WP-835 AC3 a worker that fails to load answers every pending parse with a failure', async () => {
    class Broken extends FakeWorker {
      override postMessage() {
        queueMicrotask(() => this.onerror?.({ message: 'no chunk' }));
      }
    }
    vi.stubGlobal('Worker', Broken);
    const parser = createParser();
    expect(await parser.parse(SAMPLE)).toEqual({
      ok: false,
      reason: 'the parser could not be loaded',
    });
    // The next parse starts a fresh worker.
    await parser.parse(SAMPLE);
    expect(FakeWorker.made).toHaveLength(2);
    parser.dispose();
  });

  it('WP-835 AC3 without Worker support the Visual tab is unavailable, not broken', async () => {
    vi.stubGlobal('Worker', undefined);
    expect(await createParser().parse(SAMPLE)).toEqual({
      ok: false,
      reason: 'this browser cannot run the parser',
    });
  });

  it('WP-835 AC3 a disposed client answers late parses with a failure', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const parser = createParser();
    const pending = parser.parse(SAMPLE);
    parser.dispose();
    expect(await pending).toEqual({ ok: false, reason: 'the parser was closed' });
  });
});

describe('WP-835 deliverable 2 leaving the studio', () => {
  const here = 'https://console.test/t/acme/config/mappings/m1';
  const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  const link = (href: string, extra: { target?: string; download?: boolean } = {}) => ({
    href,
    target: extra.target ?? '',
    download: extra.download ?? false,
  });

  it('WP-835 deliverable 2 a plain click on a link to another page leaves', () => {
    expect(leavesPage(click, link('https://console.test/t/acme/partners'), here)).toBe(true);
    expect(leavesPage(click, link('https://elsewhere.test/'), here)).toBe(true);
    expect(leavesPage(click, link(`${here}?version=1`), here)).toBe(true);
  });

  it('WP-835 deliverable 2 new tabs, downloads, hash links and other buttons stay', () => {
    expect(leavesPage(click, link(`${here}#history`), here)).toBe(false);
    expect(leavesPage({ ...click, ctrlKey: true }, link('/x'), here)).toBe(false);
    expect(leavesPage({ ...click, metaKey: true }, link('/x'), here)).toBe(false);
    expect(leavesPage({ ...click, shiftKey: true }, link('/x'), here)).toBe(false);
    expect(leavesPage({ ...click, button: 1 }, link('/x'), here)).toBe(false);
    expect(leavesPage(click, link('/x', { target: '_blank' }), here)).toBe(false);
    expect(leavesPage(click, link('/x', { download: true }), here)).toBe(false);
    expect(leavesPage(click, link(''), here)).toBe(false);
    expect(leavesPage(click, link('javascript:void(0)'), here)).toBe(false);
  });
});

describe('WP-835 the parse worker under the CSP (Q-481)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('WP-835 Q-481 the worker makes Zod jitless before the request schema runs', async () => {
    vi.resetModules();
    const constructed: unknown[][] = [];
    const Spy = new Proxy(Function, {
      construct(target, args: unknown[]) {
        constructed.push(args);
        return Reflect.construct(target, args);
      },
    });
    vi.stubGlobal('Function', Spy);
    await import('../src/lib/mappings/worker-jitless');
    const { z } = await import('zod');
    const { handleParse: fresh } = await import('../src/lib/mappings/parse-handler');
    expect(fresh({ id: 1, source: 'x' }, () => ({ kind: 'failure', reason: 'r' })).id).toBe(1);
    expect(constructed).toEqual([]);
    expect(z.config().jitless).toBe(true);
    z.config({ jitless: false });
  });

  it('WP-835 Q-481 the worker imports the jitless setting before anything else', () => {
    const text = readFileSync(
      resolve(process.cwd(), 'src/components/mappings/parse.worker.ts'),
      'utf8',
    );
    const imports = [...text.matchAll(/^import .+$/gm)].map((m) => m[0]);
    expect(imports[0]).toBe("import '../../lib/mappings/worker-jitless';");
  });
});
