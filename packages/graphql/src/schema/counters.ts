import { counterEntityId } from '../admin-helpers.ts';
import { builder } from '../builder.ts';
import { tenantIdOf } from '../context.ts';
import type { CounterRec } from '../records.ts';
import { done, failed, notFound, payloadOf, type UserErrorShape } from './common.ts';

const Counter = builder.objectRef<CounterRec>('Counter').implement({
  fields: (t) => ({
    key: t.exposeString('key'),
    value: t.exposeString('value', {
      description: 'Decimal digits; a counter may exceed the 32-bit Int range (Q-011).',
    }),
  }),
});

const CounterPayload = payloadOf('CounterPayload', 'counter', Counter);

builder.queryFields((t) => ({
  counters: t.field({
    // Q-225 (decided 2026-12-22): section 14 "Counters and state" is read by every role;
    // resetCounter below stays admin-only (section 15).
    authScopes: { viewer: true },
    type: [Counter],
    args: { prefix: t.arg.string() },
    // SPEC-Q-024: the tracking store scans for counters, capped at MAX_COUNTER_PAGES (Q-213).
    resolve: async (_, { prefix }, ctx) => {
      const { counters, truncated } = await ctx.sources.counters.list(prefix ?? '');
      // SPEC-Q-213: `[Counter!]!` has no room for a truncation flag without a contract change,
      // so a capped listing is logged (key prefix length only, never values).
      if (truncated) {
        ctx.log.warn('counters listing truncated', {
          returned: counters.length,
          prefixLength: (prefix ?? '').length,
        });
      }
      return counters;
    },
  }),
}));

builder.mutationFields((t) => ({
  resetCounter: t.field({
    authScopes: { admin: true },
    type: CounterPayload,
    args: {
      key: t.arg.string({ required: true }),
      value: t.arg.int({ required: true }),
      confirm: t.arg.string({ required: true }),
    },
    resolve: async (_, { key, value, confirm }, ctx) => {
      const errors: UserErrorShape[] = [];
      // Q-075 point 4: the typed confirmation is the counter key, exactly.
      if (confirm !== key) {
        errors.push({
          field: ['confirm'],
          code: 'CONFIG_INVALID',
          message: 'Type the counter key to confirm',
        });
      }
      if (value < 0) {
        errors.push({ field: ['value'], code: 'CONFIG_INVALID', message: 'Must not be negative' });
      }
      if (errors.length > 0) return failed('counter', errors);
      const before = await ctx.sources.counters.get(key);
      if (before === null) throw notFound('Counter', key);
      await ctx.sources.counters.reset(key, BigInt(value));
      const after: CounterRec = { key, value: String(value) };
      // REQ-CNT-002: the reset is audited with the old and new values.
      await ctx.audit.record({
        action: 'resetCounter',
        entityType: 'counter',
        entityId: counterEntityId(tenantIdOf(ctx), key),
        before: { key, value: before.value },
        after: { key, value: after.value },
      });
      return done('counter', after);
    },
  }),
}));
