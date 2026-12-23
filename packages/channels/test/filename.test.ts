import { createMemoryTrackingStore, TestClock } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkFilename,
  createCounterAllocator,
  FILENAME_COUNTER_CALL_INDEX_BASE,
  parseFilenameTemplate,
  renderFilename,
  tempName,
  validateFilenameTemplate,
} from '../src/filename.ts';
import { TENANT } from './helpers.ts';

const ARTIFACT = '0190a8f0-0000-7000-8000-0000000000a1';
const values = {
  partner: 'ACME',
  messageType: 'ORDERS',
  controlRef: '000123',
  businessRef: 'PO-77',
  artifactId: ARTIFACT,
};

async function rejection(promise: Promise<unknown>): Promise<SpurError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('renderFilename', () => {
  const clock = new TestClock('2026-12-31T23:30:05.042Z');

  it.each([
    ['{partner}', 'ACME'],
    ['{messageType}', 'ORDERS'],
    ['{controlRef}', '000123'],
    ['{businessRef}', 'PO-77'],
    ['{artifactId}', ARTIFACT],
    ['{date:YYYYMMDD}', '20261231'],
    ['{time:HHmmss}', '233005'],
    ['{date}', '20261231'],
    ['{time}', '233005'],
    ['{date:YY-MM-DD}', '26-12-31'],
    ['{time:HH.mm.ss_SSS}', '23.30.05_042'],
    ['{partner}_{messageType}_{controlRef}.edi', 'ACME_ORDERS_000123.edi'],
  ])('REQ-CH-001 renders %s', async (template, expected) => {
    expect(await renderFilename(template, values, { clock, timezone: 'UTC' })).toBe(expected);
  });

  it('REQ-CH-001 {date} and {time} follow the channel time zone on the test clock', async () => {
    const deps = { clock, timezone: 'Europe/Amsterdam' };
    expect(await renderFilename('{date:YYYYMMDD}T{time:HHmmss}', values, deps)).toBe(
      '20270101T003005',
    );
    const ny = await renderFilename('{date}{time}', values, {
      clock,
      timezone: 'America/New_York',
    });
    expect(ny).toBe('20261231183005');
    const midnight = new TestClock('2026-06-01T00:00:00.000Z');
    expect(await renderFilename('{time}', values, { clock: midnight, timezone: 'UTC' })).toBe(
      '000000',
    );
  });

  it('REQ-CH-001 {counter:key} rendered twice for the same artifact returns the same number', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const counter = createCounterAllocator(tracking, TENANT, ARTIFACT);
    const deps = { clock, timezone: 'UTC', counter };
    const first = await renderFilename('INV{counter:acme-out}_{counter:acme-out}', values, deps);
    const second = await renderFilename('INV{counter:acme-out}_{counter:acme-out}', values, deps);
    expect(first).toBe('INV1_2');
    expect(second).toBe(first);
    const other = createCounterAllocator(tracking, TENANT, '0190a8f0-0000-7000-8000-0000000000a2');
    expect(await renderFilename('{counter:acme-out}', values, { ...deps, counter: other })).toBe(
      '3',
    );
    const allocations = await tracking.listCounterAllocations(TENANT, ARTIFACT);
    expect(allocations.map((a) => a.callIndex)).toEqual([
      FILENAME_COUNTER_CALL_INDEX_BASE,
      FILENAME_COUNTER_CALL_INDEX_BASE + 1,
    ]);
  });

  it.each([
    '{unknown}',
    '{partner:x}',
    '{date:hh}',
    '{time:YYYY}',
    '{counter}',
    '{counter:bad key}',
    'a/b{partner}',
    'name?.edi',
    'a{partner',
    'a}b',
    '',
  ])('REQ-CH-001 template %j fails with CONFIG_INVALID at validation', (template) => {
    let error: unknown;
    try {
      validateFilenameTemplate(template);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SpurError);
    expect((error as SpurError).code).toBe('CONFIG_INVALID');
  });

  it('REQ-CH-001 missing or illegal values, a missing allocator and a bad zone fail with CONFIG_INVALID', async () => {
    const deps = { clock, timezone: 'UTC' };
    const { controlRef: _c, ...noRef } = values;
    expect((await rejection(renderFilename('{controlRef}', noRef, deps))).code).toBe(
      'CONFIG_INVALID',
    );
    expect(
      (await rejection(renderFilename('{partner}', { ...values, partner: 'A/B' }, deps))).code,
    ).toBe('CONFIG_INVALID');
    expect((await rejection(renderFilename('{counter:k}', values, deps))).code).toBe(
      'CONFIG_INVALID',
    );
    expect(
      (await rejection(renderFilename('{date}', values, { clock, timezone: 'Mars/Base' }))).code,
    ).toBe('CONFIG_INVALID');
    expect((await rejection(renderFilename('..', values, deps))).code).toBe('CONFIG_INVALID');
  });

  it('REQ-CH-001 rendering safe values never yields a character illegal in a remote filename', async () => {
    const safe = fc.stringMatching(/^[A-Za-z0-9._-]{1,20}$/);
    await fc.assert(
      fc.asyncProperty(
        safe,
        safe,
        fc.date({ min: new Date('2000-01-01'), max: new Date('2099-12-31'), noInvalidDate: true }),
        async (partner, messageType, date) => {
          const name = await renderFilename(
            '{partner}_{messageType}_{date}{time}.edi',
            { ...values, partner, messageType },
            { clock: new TestClock(date), timezone: 'Asia/Kolkata' },
          );
          expect(name).not.toMatch(/[/\\:*?"<>|]/);
          expect(name.startsWith(`${partner}_${messageType}_`)).toBe(true);
          expect(name).toMatch(/_\d{14}\.edi$/);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('REQ-CH-001 parses templates into tokens', () => {
    expect(parseFilenameTemplate('x{partner}y')).toEqual([
      { kind: 'text', text: 'x' },
      { kind: 'value', name: 'partner' },
      { kind: 'text', text: 'y' },
    ]);
  });

  it('REQ-CH-001 checkFilename takes a plain name and refuses one that could leave the folder', () => {
    expect(checkFilename('orders 1223.csv')).toBe('orders 1223.csv');
    for (const name of ['', '.', '..', '../a', 'a/b', 'a\\b', 'a\u0000', 'a\nb', 'a'.repeat(256)]) {
      expect(() => checkFilename(name)).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
  });

  it('REQ-ENG-006 tempName gives a hidden temporary name that differs from the final name', () => {
    expect(tempName('a.edi')).toBe('.a.edi.spur-tmp');
    fc.assert(fc.property(fc.string({ minLength: 1 }), (name) => tempName(name) !== name));
  });
});
