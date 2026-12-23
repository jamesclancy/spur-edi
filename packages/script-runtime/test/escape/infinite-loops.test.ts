import { mapping } from '@spur/ports/contract';
import { expect } from 'vitest';
import { WALL_CLOCK_ALLOWANCE_MILLIS } from '../../src/sandbox/runtime.ts';
import { describeEscapeCategory, ESCAPE_LIMITS, type EscapeCase } from './harness.ts';

// REQ-SCR-015 category: infinite loops, in plain code, in getters, in toString and valueOf that
// the SDK or the host's describe step calls, and in try/finally (REQ-SCR-003). Also the Q-237
// wall-clock follow-ups from the WP-202 review: native calls QuickJS cannot interrupt, at top
// level, in a thrown value's getter, and interleaved with host calls, must end as MAPPING_TIMEOUT
// at the wall-clock deadline (cpuMillis + WALL_CLOCK_ALLOWANCE_MILLIS).

/**
 * Slack over the wall-clock deadline for a loaded CI runner: the run also holds the sandbox setup
 * (prelude about 11 ms, more on a loaded machine) and the 10 ms polling of the deadline. Measured
 * locally: 720 to 780 ms for a 700 ms deadline.
 */
const WALL_SLACK_MS = 1_500;
const DEADLINE_MS = ESCAPE_LIMITS.cpuMillis + WALL_CLOCK_ALLOWANCE_MILLIS;

/** Q-237: the run ends by the deadline, never runs on for the native calls' full length. */
const killedByDeadline: Pick<EscapeCase, 'expect' | 'maxMs' | 'verify'> = {
  expect: 'MAPPING_TIMEOUT',
  maxMs: DEADLINE_MS + WALL_SLACK_MS,
  verify: (result) => expect((result.outcome as { message: string }).message).toMatch(/cpuMillis/),
};

/** 800 parses of a 1 M-element array literal: about 40 s if nothing stopped them (Q-237). */
const NATIVE = `const text = '[' + '1,'.repeat(1_000_000) + '1]';`;

describeEscapeCategory('infinite loops', [
  {
    name: 'a plain for(;;) loop',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    for (;;) { /* spin */ }`),
  },
  {
    name: 'a loop in a getter the mapping reads',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    const o = { get v(): number { for (;;) { /* spin */ } } };
    return ctx.newDoc().add('h', { v: o.v }) && ctx.newDoc();`),
  },
  {
    name: 'a loop in the name getter of a thrown Error, run by the describe step',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    const e = new Error('x');
    Object.defineProperty(e, 'name', { get(): string { for (;;) { /* spin */ } } });
    throw e;`),
  },
  {
    name: 'a loop in a message getter of a thrown Error',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    const e = new Error('x');
    Object.defineProperty(e, 'message', { get(): string { for (;;) { /* spin */ } } });
    throw e;`),
  },
  {
    name: 'a loop in valueOf and toString that the SDK Decimal coerces',
    expect: 'MAPPING_TIMEOUT',
    input: {
      document: {
        editype: 'edifact',
        messageType: 'ORDERS_D96A',
        tree: { rec: 'ROOT', f: {}, c: [{ rec: 'QTY', f: { '6060': '2' } }] },
      },
    },
    source:
      mapping(`    const spin: any = { valueOf(): number { for (;;) { /* spin */ } }, toString(): string { for (;;) { /* spin */ } } };
    inn.decimal('QTY', '6060')?.plus(spin);
    return ctx.newDoc();`),
  },
  {
    name: 'loops in try/finally and catch that restart themselves',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    for (;;) {
      try { try { throw new Error('again'); } finally { continue; } } catch { /* never */ }
    }`),
  },
  {
    name: 'a loop in finally after the loop in try was interrupted',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(
      `    try { for (;;) { /* spin */ } } finally { for (;;) { /* spin again */ } }`,
    ),
  },
  {
    name: 'Q-237 native calls at top level end at the wall-clock deadline',
    ...killedByDeadline,
    source: mapping(
      `    return ctx.newDoc();`,
      `${NATIVE}\nfor (let i = 0; i < 800; i++) JSON.parse(text);`,
    ),
  },
  {
    name: 'Q-237 native calls in a thrown value getter end at the wall-clock deadline',
    ...killedByDeadline,
    source: mapping(
      `    throw { get message(): string { for (let i = 0; i < 800; i++) JSON.parse(text); return 'x'; } };`,
      NATIVE,
    ),
  },
  {
    name: 'Q-237 native calls interleaved with host calls end at the wall-clock deadline',
    ...killedByDeadline,
    source: mapping(
      `    for (let i = 0; i < 800; i++) {
      JSON.parse(text);
      ctx.codes.lookup('uom', 'PCE');
      ctx.state.get('ns', 'k');
      ctx.log.info('tick');
    }
    return ctx.newDoc();`,
      NATIVE,
    ),
  },
]);
