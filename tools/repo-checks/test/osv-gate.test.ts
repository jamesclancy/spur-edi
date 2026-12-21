import { describe, expect, it } from 'vitest';
import { checkOsvFindings, parseOsvExceptions, parseOsvReport } from '../src/osv-gate.ts';
import { readJsonFixture } from './helpers.ts';

const run = (file: string, exceptions = parseOsvExceptions({ exceptions: [] })) =>
  checkOsvFindings(parseOsvReport(readJsonFixture('osv', file)), exceptions);

describe('osv gate', () => {
  it('REQ-SEC-010 section 17 gate 6 passes a clean report', () => {
    expect(run('clean.json')).toEqual([]);
  });

  it('REQ-SEC-010 section 17 gate 6 fails a critical finding', () => {
    expect(run('critical.json')).toEqual([
      { package: 'fixture-http@1.0.0', ids: ['GHSA-aaaa-bbbb-cccc'], severity: '9.8' },
    ]);
  });

  it('REQ-SEC-010 section 17 gate 6 fails a high finding', () => {
    expect(run('high.json')).toHaveLength(1);
  });

  it('REQ-SEC-010 section 17 gate 6 passes a medium finding', () => {
    expect(run('medium.json')).toEqual([]);
  });

  it('REQ-SEC-010 section 17 gate 6 treats an unknown severity as high', () => {
    expect(run('unknown-severity.json')).toEqual([
      { package: 'fixture-old@0.1.0', ids: ['OSV-2026-1'], severity: 'unknown' },
    ]);
  });

  it('REQ-SEC-010 section 17 gate 6 accepts a recorded exception by id or alias', () => {
    const byAlias = parseOsvExceptions({
      exceptions: [
        { id: 'CVE-2026-0001', reason: 'fixture: vulnerable code path is never called' },
      ],
    });
    expect(run('critical.json', byAlias)).toEqual([]);
  });

  it('REQ-SEC-010 section 17 gate 6 osv exceptions require a reason', () => {
    expect(() => parseOsvExceptions({ exceptions: [{ id: 'GHSA-x', reason: '' }] })).toThrow();
  });
});
