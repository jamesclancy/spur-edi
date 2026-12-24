// WP-306c deliverable 2: the overdue rule of a merge batch file's flush, as a table.
import { describe, expect, it } from 'vitest';
import { type FlushDueInput, type FlushNotDueReason, flushDue } from '../../src/index.ts';

const STALE = 1800;
const NOW = new Date('2026-12-24T12:00:00.000Z');
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1000).toISOString();
const ahead = (seconds: number): string => ago(-seconds);

const waiting = { status: 'queued', stage: 'translated', updatedAt: ago(STALE + 1) } as const;

type Row = [string, Partial<FlushDueInput>, true | FlushNotDueReason];

const rows: Row[] = [
  // The file itself.
  ['a file that is processing', { file: { ...waiting, status: 'processing' } }, 'not-waiting'],
  ['a file that is ok', { file: { ...waiting, status: 'ok' } }, 'not-waiting'],
  ['a file at enveloped', { file: { ...waiting, stage: 'enveloped' } }, 'not-waiting'],
  [
    'a file written exactly at the cut-off',
    { file: { ...waiting, updatedAt: ago(STALE) } },
    'fresh',
  ],
  ['a file written a minute ago', { file: { ...waiting, updatedAt: ago(60) } }, 'fresh'],
  // Records that are missing.
  ['no MERGE_BATCH event', { ref: undefined }, 'no-batch-event'],
  ['a batch that does not exist', { batch: null }, 'no-batch'],
  // Closed batches: a flush started and its job was lost.
  ['a flushing window batch', { batch: { status: 'flushing', flushAt: ahead(600) } }, true],
  ['a flushed window batch', { batch: { status: 'flushed', flushAt: ahead(600) } }, true],
  [
    'a flushing per-run batch of a running run',
    { ref: { policy: 'per-run' }, batch: { status: 'flushing' }, run: { status: 'running' } },
    true,
  ],
  ['a flushed per-run batch', { ref: { policy: 'per-run' }, batch: { status: 'flushed' } }, true],
  [
    'a flushing batch whose file is fresh',
    { batch: { status: 'flushing' }, file: { ...waiting, updatedAt: ago(10) } },
    'fresh',
  ],
  // Open window batches.
  [
    'an open window before flushAt',
    { batch: { status: 'open', flushAt: ahead(60) } },
    'window-open',
  ],
  [
    'an open window just past flushAt',
    { batch: { status: 'open', flushAt: ago(60) } },
    'window-open',
  ],
  [
    'an open window one second short of flushAt plus the age limit',
    { batch: { status: 'open', flushAt: ago(STALE - 1) } },
    'window-open',
  ],
  [
    'an open window at flushAt plus the age limit',
    { batch: { status: 'open', flushAt: ago(STALE) } },
    true,
  ],
  ['an open window long overdue', { batch: { status: 'open', flushAt: ago(10 * STALE) } }, true],
  ['an open window with no flushAt', { batch: { status: 'open' } }, 'no-flush-at'],
  // Open per-run batches.
  [
    'an open per-run batch of a running run',
    { ref: { policy: 'per-run' }, batch: { status: 'open' }, run: { status: 'running' } },
    'run-running',
  ],
  [
    'an open per-run batch of a running run whose file is days old',
    {
      ref: { policy: 'per-run' },
      batch: { status: 'open' },
      run: { status: 'running' },
      file: { ...waiting, updatedAt: ago(5 * 86_400) },
    },
    'run-running',
  ],
  [
    'an open per-run batch of a run that does not exist',
    { ref: { policy: 'per-run' }, batch: { status: 'open' }, run: null },
    'no-run',
  ],
  ...(['ok', 'error'] as const).flatMap((status): Row[] => [
    [
      `an open per-run batch of a run ${status} a minute ago`,
      { ref: { policy: 'per-run' }, batch: { status: 'open' }, run: { status, endedAt: ago(60) } },
      'run-recent',
    ],
    [
      `an open per-run batch of a run ${status} one second short of the age limit ago`,
      {
        ref: { policy: 'per-run' },
        batch: { status: 'open' },
        run: { status, endedAt: ago(STALE - 1) },
      },
      'run-recent',
    ],
    [
      `an open per-run batch of a run ${status} the age limit ago`,
      {
        ref: { policy: 'per-run' },
        batch: { status: 'open' },
        run: { status, endedAt: ago(STALE) },
      },
      true,
    ],
    [
      `an open per-run batch of a run ${status} with no endedAt`,
      { ref: { policy: 'per-run' }, batch: { status: 'open' }, run: { status } },
      'run-recent',
    ],
  ]),
];

describe('flushDue (WP-306c)', () => {
  it.each(rows)('CR-035 REQ-ENG-003 WP-306c %s', (_name, over, expected) => {
    const input: FlushDueInput = {
      file: waiting,
      ref: { policy: 'window' },
      batch: { status: 'open', flushAt: ago(STALE) },
      now: NOW,
      staleSeconds: STALE,
      ...over,
    };
    expect(flushDue(input)).toEqual(
      expected === true ? { due: true } : { due: false, reason: expected },
    );
  });

  it('CR-035 WP-306c AC4 an open per-run batch of a running run is never due, at any age', () => {
    for (const days of [0, 1, 30, 365]) {
      const verdict = flushDue({
        file: { ...waiting, updatedAt: ago(days * 86_400 + STALE + 1) },
        ref: { policy: 'per-run' },
        batch: { status: 'open' },
        run: { status: 'running' },
        now: NOW,
        staleSeconds: STALE,
      });
      expect(verdict).toEqual({ due: false, reason: 'run-running' });
    }
  });

  it('CR-035 Decision 1 WP-306c the age limit is the given one', () => {
    const input: FlushDueInput = {
      file: { ...waiting, updatedAt: ago(61) },
      ref: { policy: 'window' },
      batch: { status: 'open', flushAt: ago(60) },
      now: NOW,
      staleSeconds: 60,
    };
    expect(flushDue(input)).toEqual({ due: true });
    expect(flushDue({ ...input, staleSeconds: 61 })).toEqual({ due: false, reason: 'fresh' });
  });
});
