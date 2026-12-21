import { builder } from '../builder.ts';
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
    type: [Counter],
    args: { prefix: t.arg.string() },
    resolve: (_, { prefix }, ctx) =>
      ctx.data.counters.filter((c) => !prefix || c.key.startsWith(prefix)),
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
    resolve: (_, { key, value, confirm }, ctx) => {
      const counter = ctx.data.counters.find((c) => c.key === key);
      if (counter === undefined) throw notFound('Counter', key);
      const errors: UserErrorShape[] = [];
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
      counter.value = String(value);
      return done('counter', counter);
    },
  }),
}));
