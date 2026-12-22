import { readFileSync } from 'node:fs';
import { scriptInput } from '@spur/ports/contract';
import { afterAll, describe, expect, it } from 'vitest';
import { fixture } from '../helpers.ts';
import { compileBundle } from '../sandbox-helpers.ts';
import { ARTIFACT, closeSession, contextEnv, sharedSession, TENANT } from './helpers.ts';

// WP-204 AC12: the section 10 example, exactly as written, on the ORDERS golden input, with a
// host built by createScriptHost over the memory tracking store and a snapshot holding `uom`.

afterAll(closeSession);

const ORDERS_TREE = (
  JSON.parse(
    readFileSync(
      new URL('../../../test-fixtures/edifact/orders-default/expected-tree.json', import.meta.url),
      'utf8',
    ),
  ) as { documents: unknown[] }
).documents[0];

const SPEC = readFileSync(
  new URL('../../../../specs/sections/10-mapping-scripts.md', import.meta.url),
  'utf8',
);

describe('WP-204 section 10 example', () => {
  it('section 10 AC12 the full example, ctx.fmt.date included, produces the acme_order_v1 tree', async () => {
    const example = fixture('orders-to-json.ts');
    // The fixture is the spec's example, byte for byte.
    expect(SPEC).toContain(example.trim());
    expect(example).toContain('ctx.fmt.date(');

    const { host, tracking, logger } = contextEnv();
    const session = await sharedSession();
    const result = await session.run(
      await compileBundle(example),
      scriptInput({
        artifactId: ARTIFACT,
        document: { editype: 'edifact', messageType: 'ORDERS_D96A', tree: ORDERS_TREE },
      }),
      host(),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.businessRef).toBe('PO-7001');
    const line = (lineNumber: string, item: string, quantity: string) => ({
      rec: 'lines',
      f: {},
      c: [{ rec: 'line', f: { lineNumber, item, quantity } }],
    });
    expect(result.outputs).toEqual([
      {
        editype: 'json',
        messageType: 'acme_order_v1',
        tree: {
          rec: 'acme_order_v1',
          f: {},
          c: [
            {
              rec: 'header',
              f: { orderNumber: 'PO-7001', orderDate: '2026-12-21', buyer: { id: 'ACME' } },
            },
            line('1', 'ITEM-0001', '48.5'),
            line('2', 'ITEM-0002', '12'),
          ],
        },
      },
    ]);
    expect(result.sideEffects).toEqual({ counters: [], state: [] });
    expect(result.logs).toEqual([]);
    expect(logger.lines).toEqual([]);
    expect(await tracking.listCounterAllocations(TENANT, ARTIFACT)).toEqual([]);
  });
});
