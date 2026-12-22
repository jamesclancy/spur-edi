import { describe, expect, it } from 'vitest';
import { fmt } from '../../src/runtime/fmt.ts';
import type { SdkHost } from '../../src/runtime/run.ts';
import { createServices, MAX_STATE_VALUE_BYTES, utf8Length } from '../../src/runtime/services.ts';

// WP-204 context services in Node: argument checks and what reaches the bridge. The sandbox runs
// are in packages/script-runtime/test/context.

interface Call {
  fn: string;
  args: unknown[];
}

function recordingHost(overrides: Partial<SdkHost> = {}): SdkHost & { calls: Call[] } {
  const calls: Call[] = [];
  const rec =
    <T>(fn: string, result: T) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
      return result;
    };
  return {
    calls,
    chain: rec('chain', undefined),
    lookup: rec('lookup', 'EA'),
    reverse: rec('reverse', 'PCE'),
    now: () => '2026-12-22T10:30:00.000Z',
    log: rec('log', undefined),
    counterNext: rec('counterNext', '7'),
    stateGet: rec('stateGet', '{"n":1}'),
    stateSet: rec('stateSet', undefined),
    stateDelete: rec('stateDelete', undefined),
    ...overrides,
  };
}

const mappingError = (message: RegExp | string) =>
  expect.objectContaining({ code: 'MAPPING_ERROR', message: expect.stringMatching(message) });

describe('WP-204 context services (Node)', () => {
  it('REQ-CL-003 AC1 codes pass list, key and column to the bridge; require names list and key', () => {
    const host = recordingHost({ lookup: () => null });
    const ctx = createServices(host);
    expect(ctx.codes.lookup('uom', 'PCE')).toBeNull();
    expect(() => ctx.codes.require('uom', 'XXX', 'name')).toThrow(
      mappingError('Code list uom has no entry for key "XXX" in column name'),
    );
    const found = createServices(recordingHost());
    expect(found.codes.require('uom', 'PCE')).toBe('EA');
    expect(found.codes.reverse('uom', 'EA', 'x12')).toBe('PCE');
    expect(() => found.codes.lookup('', 'k')).toThrow(mappingError(/list/));
    expect(() => found.codes.lookup('uom', 1 as never)).toThrow(mappingError(/key/));
    expect(() => found.codes.reverse('uom', 'v', '' as never)).toThrow(mappingError(/column/));
  });

  it('REQ-CNT-001 AC5 counters pass the base key and reset mode; the host adds the suffix', () => {
    const host = recordingHost();
    const ctx = createServices(host);
    expect(ctx.counters.next('inv', { pad: 4, reset: 'daily' })).toBe('0007');
    expect(ctx.counters.next('inv', null as never)).toBe('7');
    expect(host.calls).toEqual([
      { fn: 'counterNext', args: ['inv', 'daily'] },
      { fn: 'counterNext', args: ['inv', 'never'] },
    ]);
    expect(() => ctx.counters.next('inv', { pad: 65 })).toThrow(mappingError(/pad/));
    expect(() => ctx.counters.next('inv@20261222')).toThrow(mappingError(/# or @/));
    expect(() => ctx.counters.next('é'.repeat(257))).toThrow(mappingError(/512 bytes/));
  });

  it('REQ-ST-001 state namespaces and keys refuse # and @ and stay within 512 bytes', () => {
    const ctx = createServices(recordingHost());
    expect(() => ctx.state.get('a#b', 'k')).toThrow(mappingError(/namespace must not contain/));
    expect(() => ctx.state.set('n', 'k@1', 1)).toThrow(mappingError(/key must not contain/));
    expect(() => ctx.state.delete('n', 'k#x')).toThrow(mappingError(/key must not contain/));
    expect(() => ctx.state.get('n', '€'.repeat(171))).toThrow(mappingError(/512 bytes/));
    expect(ctx.state.get('n', '€'.repeat(170))).toEqual({ n: 1 });
  });

  it('REQ-ST-001 AC6 AC7 state values are JSON of at most 64 KB; ttlSeconds is a positive integer', () => {
    const host = recordingHost();
    const ctx = createServices(host);
    expect(ctx.state.get('n', 'k')).toEqual({ n: 1 });
    expect(createServices(recordingHost({ stateGet: () => null })).state.get('n', 'k')).toBeNull();
    ctx.state.set('n', 'k', { a: [1, 'é'] }, { ttlSeconds: 30 });
    ctx.state.set('n', 'k', 'x'.repeat(MAX_STATE_VALUE_BYTES - 2));
    ctx.state.delete('n', 'k');
    expect(host.calls.map((c) => [c.fn, c.args[3]])).toEqual([
      ['stateGet', undefined],
      ['stateSet', 30],
      ['stateSet', undefined],
      ['stateDelete', undefined],
    ]);
    expect(() => ctx.state.set('n', 'k', 'x'.repeat(MAX_STATE_VALUE_BYTES - 1))).toThrow(
      mappingError(/65536 bytes/),
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const value of [undefined, () => 1, cyclic, 1n]) {
      expect(() => ctx.state.set('n', 'k', value)).toThrow(mappingError(/JSON value/));
    }
    for (const ttlSeconds of [0, -1, 1.5, '60']) {
      expect(() => ctx.state.set('n', 'k', 1, { ttlSeconds } as never)).toThrow(
        mappingError(/ttlSeconds/),
      );
    }
    expect(() => ctx.state.set('n', 'k', 1, 5 as never)).toThrow(mappingError(/options/));
    expect(() => ctx.state.delete('n', '')).toThrow(mappingError(/key/));
  });

  it('REQ-ST-001 utf8Length counts bytes as the host does', () => {
    // Node's Buffer.byteLength gives these; a lone surrogate is U+FFFD, 3 bytes.
    const cases = [
      ['', 0],
      ['abc', 3],
      ['é', 2],
      ['€', 3],
      ['😀', 4],
      ['\ud800', 3],
      ['\udc00x', 4],
      ['a\ud83d', 4],
    ] as const;
    for (const [text, bytes] of cases) {
      expect(utf8Length(text), JSON.stringify(text)).toBe(bytes);
    }
  });

  it('REQ-CON-008 AC9 log entries go to the bridge with data as JSON text', () => {
    const host = recordingHost();
    const ctx = createServices(host);
    ctx.log.info('hello');
    ctx.log.warn('careful', { n: 1 });
    expect(host.calls).toEqual([
      { fn: 'log', args: ['info', 'hello'] },
      { fn: 'log', args: ['warn', 'careful', '{"n":1}'] },
    ]);
    expect(() => ctx.log.info('m', null as never)).toThrow(mappingError(/data/));
    expect(ctx.now()).toBe('2026-12-22T10:30:00.000Z');
  });
});

describe('WP-204 ctx.fmt (Node)', () => {
  it('Q-231 AC10 fmt.date writes optional parts only when the value has their tokens', () => {
    expect(fmt.date('1030', 'HHmm', 'HH:mm[:SS]')).toBe('10:30');
    expect(fmt.date('103015', 'HHmm[SS]', 'HH:mm[:SS]')).toBe('10:30:15');
    expect(fmt.date('20261222103015', 'CCYYMMDDHHmmSS', 'ISO')).toBe('2026-12-22T10:30:15');
    expect(fmt.date('2026122210', 'CCYYMMDDHH', 'ISO')).toBe('2026-12-22T10:00');
    expect(fmt.date('2026-12-22T10:30', 'ISO', 'ISO')).toBe('2026-12-22T10:30');
    expect(fmt.date('20261222', 'CCYYMMDD', 'YYMMDD')).toBe('261222');
    expect(fmt.date('20261222', 'CCYYMMDD', 'CCYY.MM')).toBe('2026.12');
    expect(fmt.date('1030', 'HHmm', 'HHmm[SS[dd]]')).toBe('1030');
    expect(fmt.date('10301599', 'HHmmSSdd', 'HHmm[SS[dd]]')).toBe('10301599');
  });

  it('Q-231 AC10 fmt.date rejects bad formats, values and missing tokens with MAPPING_ERROR', () => {
    for (const [v, from, to, message] of [
      ['20261222', 'CCYYMMDQ', 'ISO', /from format/],
      ['20261222', 'CCYYMMDD', 'X'.repeat(65), /to format/],
      ['20261222', 1, 'ISO', /from must be a string/],
      [1, 'CCYYMMDD', 'ISO', /value must be a string/],
      ['2026122', 'CCYYMMDD', 'ISO', /not a valid date/],
      ['2026-02-30', 'ISO', 'CCYYMMDD', /not a valid date/],
      ['2026-12-22T24:00', 'ISO', 'CCYYMMDD', /not a valid date/],
      ['20261222', 'CCYYMMDD', 'CCYYMMDDHHmm', /the value has no HH/],
      ['1030', 'HHmm', 'ISO', /needs a value with a year, month and day/],
      ['1060', 'HHmm', 'ISO', /not a valid date/],
      ['1300', 'MMDD', 'MMDD', /not a valid date/],
    ] as const) {
      expect(() => fmt.date(v as never, from as never, to), `${v} ${from} ${to}`).toThrow(
        mappingError(message),
      );
    }
    // The formats are checked even for a null value.
    expect(() => fmt.date(null, 'Q', 'ISO')).toThrow(mappingError(/from format/));
  });

  it('Q-231 AC10 fmt.decimal and fmt.pad check their arguments', () => {
    expect(fmt.decimal('-2.345', 2)).toBe('-2.35');
    expect(fmt.decimal('7', 1)).toBe('7.0');
    for (const places of [-1, 1.5, 513, Number.NaN]) {
      expect(() => fmt.decimal('1', places)).toThrow(mappingError(/places/));
    }
    expect(() => fmt.decimal(1 as never, 2)).toThrow(mappingError(/must be a string/));
    expect(fmt.pad('7', 0)).toBe('7');
    expect(() => fmt.pad(7 as never, 3)).toThrow(mappingError(/value/));
    expect(() => fmt.pad('7', -1)).toThrow(mappingError(/length/));
    expect(() => fmt.pad('7', 3, '00')).toThrow(mappingError(/character/));
    expect(() => fmt.pad('7', 3, '0', 'middle' as never)).toThrow(mappingError(/side/));
  });
});
