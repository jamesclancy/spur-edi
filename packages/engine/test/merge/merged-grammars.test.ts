// WP-306b: the flush writes each member of a merge batch with the grammar the envelope step wrote
// and checked it with: a tenant grammar (here an overlay of the shared one), at the version the
// document was checked against, even when a newer version is published before the batch flushes.
import type { GrammarDocument } from '@spur/grammar';
import type { CompiledConfig, ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { memberGrammar } from '../../src/flush/stage.ts';
import { GrammarLookup } from '../../src/parse/config.ts';
import { ACK_999, CONTRL } from '../acks/support.ts';
import { DEMO_850, x12Order } from '../envelope/support.ts';
import { TENANT, type World } from '../framework/support.ts';
import { grammarRow } from '../parse/support.ts';
import { publish } from '../translate/support.ts';
import {
  deliveredFiles,
  engine,
  mergeWorld,
  outboundDocuments,
  processAll,
  pumpAll,
  receiveRun,
  segments,
  waitFor,
} from './support.ts';

const field = (id: string, max: number) => ({ id, type: 'AN' as const, min: 1, max });

/** A tenant overlay of the shared DEMO_850 whose ZHD carries a third element, NOTE. */
const overlay = (version: number, zhd: ReturnType<typeof field>[]): GrammarDocument => ({
  grammar: 1,
  editype: 'x12',
  messageType: 'DEMO_850',
  version,
  extends: 'x12/DEMO_850@1',
  records: { ZHD: { fields: zhd } },
});

const WITH_NOTE = overlay(2, [field('ZHD01', 22), field('ZHD02', 8), field('NOTE', 10)]);
/** A later version that drops NOTE again. */
const WITHOUT_NOTE = overlay(3, [field('ZHD01', 22), field('ZHD02', 8)]);

/** An order whose ZHD has the third element only the tenant grammar defines. */
function tenantOrder(orderNumber: string): ScriptOutputDocument {
  const order = x12Order(orderNumber);
  const tree = order.tree as { c: { rec: string; f: Record<string, string> }[] };
  return {
    ...order,
    tree: {
      ...tree,
      c: tree.c.map((n) => (n.rec === 'ZHD' ? { ...n, f: { ...n.f, NOTE: 'TENANT' } } : n)),
    },
  };
}

async function addTenantGrammar(world: World, doc: GrammarDocument): Promise<void> {
  const { grammars } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, { grammars: [...grammars, grammarRow(doc, TENANT)] });
}

const zhd = (text: string) => segments(text).filter((s) => s[0] === 'ZHD');

describe('WP-306b merged documents of a tenant grammar', () => {
  it('REQ-ENG-040 WP-306b AC1 a per-run batch is written with the tenant overlay', async () => {
    let n = 0;
    const world = await mergeWorld({ kind: 'per-run' }, () => [tenantOrder(`PO-${++n}`)]);
    await addTenantGrammar(world, WITH_NOTE);
    const { ids } = await receiveRun(world);
    const { handlers, delivered } = engine(world.deps);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);

    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    expect(zhd(files[0]?.text ?? '')).toEqual([['ZHD', 'PO-1', '20261221', 'TENANT']]);
  });

  it('REQ-ENG-041 WP-306b AC2 a window batch keeps the grammar version its documents were checked with', async () => {
    let n = 0;
    const world = await mergeWorld({ kind: 'window', windowSeconds: 60 }, () => [
      tenantOrder(`PO-${++n}`),
    ]);
    await addTenantGrammar(world, WITH_NOTE);
    const { handlers, delivered } = engine(world.deps);
    const first = await receiveRun(world);
    expect(await processAll(world, first.ids)).toEqual([]);
    await pumpAll(world, handlers);
    // The tenant publishes a newer version while the batch waits for its window.
    await addTenantGrammar(world, WITHOUT_NOTE);
    await waitFor(world, handlers, 90);

    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    expect(zhd(files[0]?.text ?? '')).toEqual([['ZHD', 'PO-1', '20261221', 'TENANT']]);
    const documents = await outboundDocuments(world, first.ids[0] as string);
    expect(documents.map((d) => d.status)).toEqual(['ok']);
  });
});

describe('WP-306b SPEC-Q-540 the grammar of a merge member', () => {
  const lookup = () =>
    new GrammarLookup({
      grammars: [
        grammarRow(DEMO_850),
        grammarRow(CONTRL),
        grammarRow(WITH_NOTE, TENANT),
        grammarRow(WITHOUT_NOTE, TENANT),
        grammarRow(ACK_999, TENANT),
      ],
    } as Pick<CompiledConfig, 'grammars'> as CompiledConfig);
  const id = ({ grammar }: { grammar: GrammarDocument }) =>
    `${grammar.messageType}@${grammar.version}`;

  it('WP-306b a member is written with the grammar version its record names', () => {
    const named = { messageType: 'DEMO_850', version: 2 };
    expect(id(memberGrammar(lookup(), 'x12', 'DEMO_850', named))).toBe('DEMO_850@2');
    const ack = { messageType: 'DEMO_999', version: 1 };
    expect(id(memberGrammar(lookup(), 'x12', '999', ack))).toBe('DEMO_999@1');
  });

  it('WP-306b a version the snapshot no longer holds gives the newest of the name', () => {
    const named = { messageType: 'DEMO_850', version: 9 };
    expect(id(memberGrammar(lookup(), 'x12', 'DEMO_850', named))).toBe('DEMO_850@3');
  });

  it('WP-306b a record that names no grammar gets the one its message type, or its acknowledgement, names', () => {
    expect(id(memberGrammar(lookup(), 'x12', 'DEMO_850', undefined))).toBe('DEMO_850@3');
    expect(id(memberGrammar(lookup(), 'x12', '999', undefined))).toBe('DEMO_999@1');
    expect(id(memberGrammar(lookup(), 'edifact', 'CONTRL', undefined))).toBe('CONTRL_22@1');
    expect(() => memberGrammar(lookup(), 'x12', 'NONE', undefined)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});
