import { describe, expect, it } from 'vitest';
import { isSpurError } from '../src/errors.ts';
import {
  assertTransition,
  canTransition,
  findTransition,
  STATUS_TRANSITIONS,
} from '../src/state-machine.ts';
import { STATUSES, type Status } from '../src/vocab.ts';

const ALLOWED = new Set([
  'queued->processing',
  'processing->ok',
  'processing->error',
  'processing->queued',
  'error->queued',
  'error->superseded',
  'ok->superseded',
  'queued->discarded',
  'error->discarded',
  'processing->discarded',
]);

const pairs: [Status, Status][] = STATUSES.flatMap((from) =>
  STATUSES.map((to): [Status, Status] => [from, to]),
);

describe('artifact status state machine', () => {
  it('REQ-ENG-001 Q-023 AC3 enumerates 36 ordered pairs and the table holds exactly 10 transitions', () => {
    expect(pairs).toHaveLength(36);
    expect(STATUS_TRANSITIONS).toHaveLength(10);
    expect(new Set(STATUS_TRANSITIONS.map((t) => `${t.from}->${t.to}`))).toEqual(ALLOWED);
    for (const t of STATUS_TRANSITIONS) expect(t.trigger.length).toBeGreaterThan(0);
  });

  it.each(pairs.filter(([f, t]) => ALLOWED.has(`${f}->${t}`)))(
    'REQ-ENG-001 allows %s -> %s',
    (from, to) => {
      expect(canTransition(from, to)).toBe(true);
      expect(assertTransition(from, to)).toEqual(findTransition(from, to));
    },
  );

  it.each(pairs.filter(([f, t]) => !ALLOWED.has(`${f}->${t}`)))(
    'REQ-ENG-001 rejects %s -> %s',
    (from, to) => {
      expect(canTransition(from, to)).toBe(false);
      let thrown: unknown;
      try {
        assertTransition(from, to);
      } catch (error) {
        thrown = error;
      }
      expect(isSpurError(thrown)).toBe(true);
      expect(thrown).toMatchObject({ code: 'ILLEGAL_TRANSITION', details: { from, to } });
    },
  );
});
