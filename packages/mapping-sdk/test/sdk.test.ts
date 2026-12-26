// Type-level checks of the section 10 SDK contract. Vitest runs these as no-ops at runtime;
// `tsc` (the package typecheck task and test/compile.test.ts) is what enforces them.
import type { Editype as DomainEditype } from '@spur/domain';
import { describe, expectTypeOf, it } from 'vitest';
import type {
  Decimal,
  Doc,
  DocNode,
  defineMapping,
  Editype,
  Fields,
  Identifier,
  MapContext,
  MappingDef,
  PartnerInfo,
} from '../index.js';

type Target = { editype: Editype; messageType: string };

describe('section 10 SDK contract', () => {
  it('section-10 AC1 defineMapping takes and returns MappingDef', () => {
    expectTypeOf<Parameters<typeof defineMapping>>().toEqualTypeOf<[def: MappingDef]>();
    expectTypeOf<ReturnType<typeof defineMapping>>().toEqualTypeOf<MappingDef>();
  });

  it('section-10 AC1 MappingDef members', () => {
    expectTypeOf<keyof MappingDef>().toEqualTypeOf<'from' | 'to' | 'map'>();
    expectTypeOf<MappingDef['from']>().toEqualTypeOf<Target>();
    expectTypeOf<MappingDef['to']>().toEqualTypeOf<Target>();
    expectTypeOf<MappingDef['map']>().toEqualTypeOf<
      // biome-ignore lint/suspicious/noConfusingVoidType: section 10 contract return type
      (input: Doc, ctx: MapContext) => void | Doc | Doc[]
    >();
  });

  it('section-10 AC1 Doc members', () => {
    expectTypeOf<keyof Doc>().toEqualTypeOf<
      | 'editype'
      | 'messageType'
      | 'one'
      | 'all'
      | 'count'
      | 'value'
      | 'require'
      | 'decimal'
      | 'add'
      | 'set'
      | 'remove'
    >();
    expectTypeOf<Doc['editype']>().toEqualTypeOf<Editype>();
    expectTypeOf<Doc['messageType']>().toEqualTypeOf<string>();
    expectTypeOf<Doc['one']>().toEqualTypeOf<(path: string) => DocNode | null>();
    expectTypeOf<Doc['all']>().toEqualTypeOf<(path: string) => DocNode[]>();
    expectTypeOf<Doc['count']>().toEqualTypeOf<(path: string) => number>();
    expectTypeOf<Doc['value']>().toEqualTypeOf<(path: string, field: string) => string | null>();
    expectTypeOf<Doc['require']>().toEqualTypeOf<(path: string, field: string) => string>();
    expectTypeOf<Doc['decimal']>().toEqualTypeOf<(path: string, field: string) => Decimal | null>();
    expectTypeOf<Doc['add']>().toEqualTypeOf<(path: string, fields?: Fields) => DocNode>();
    expectTypeOf<Doc['set']>().toEqualTypeOf<(path: string, fields: Fields) => DocNode>();
    expectTypeOf<Doc['remove']>().toEqualTypeOf<(path: string) => number>();
  });

  it('section-10 AC1 Doc readonly members', () => {
    expectTypeOf<Readonly<Pick<Doc, 'editype' | 'messageType'>>>().toEqualTypeOf<
      Pick<Doc, 'editype' | 'messageType'>
    >();
    expectTypeOf<Readonly<Pick<DocNode, 'rec'>>>().toEqualTypeOf<Pick<DocNode, 'rec'>>();
  });

  it('section-10 AC1 DocNode members', () => {
    expectTypeOf<keyof DocNode>().toEqualTypeOf<
      'rec' | 'get' | 'set' | 'one' | 'all' | 'add' | 'remove'
    >();
    expectTypeOf<DocNode['rec']>().toEqualTypeOf<string>();
    expectTypeOf<DocNode['get']>().toEqualTypeOf<(field: string) => string | null>();
    expectTypeOf<DocNode['set']>().toEqualTypeOf<
      (field: string, value: string | number | Decimal | null) => DocNode
    >();
    expectTypeOf<DocNode['one']>().toEqualTypeOf<(relPath: string) => DocNode | null>();
    expectTypeOf<DocNode['all']>().toEqualTypeOf<(relPath: string) => DocNode[]>();
    expectTypeOf<DocNode['add']>().toEqualTypeOf<(relPath: string, fields?: Fields) => DocNode>();
    expectTypeOf<DocNode['remove']>().toEqualTypeOf<() => void>();
  });

  it('section-10 AC1 MapContext data members', () => {
    expectTypeOf<keyof MapContext>().toEqualTypeOf<
      | 'route'
      | 'partners'
      | 'envelope'
      | 'newDoc'
      | 'emit'
      | 'chain'
      | 'setBusinessRef'
      | 'codes'
      | 'counters'
      | 'state'
      | 'log'
      | 'now'
      | 'fmt'
      | 'skip'
      | 'fail'
    >();
    expectTypeOf<MapContext['route']>().toEqualTypeOf<{ code: string }>();
    expectTypeOf<MapContext['partners']>().toEqualTypeOf<{
      from: PartnerInfo;
      to: PartnerInfo;
    }>();
    expectTypeOf<MapContext['envelope']>().toEqualTypeOf<{
      controlRef?: string;
      test: boolean;
      sender?: Identifier;
      receiver?: Identifier;
    }>();
    expectTypeOf<Readonly<Pick<MapContext, 'route' | 'partners' | 'envelope'>>>().toEqualTypeOf<
      Pick<MapContext, 'route' | 'partners' | 'envelope'>
    >();
  });

  it('section-10 AC1 MapContext document members', () => {
    // newDoc is generic only for typed paths (Q-014); unaugmented it is section 10's signature.
    expectTypeOf<Parameters<MapContext['newDoc']>>().toEqualTypeOf<[target?: Target]>();
    expectTypeOf<ReturnType<MapContext['newDoc']>>().toEqualTypeOf<Doc>();
    expectTypeOf<MapContext['emit']>().toEqualTypeOf<
      (doc: Doc, opts?: { toPartner?: string; businessRef?: string; filenameHint?: string }) => void
    >();
    expectTypeOf<MapContext['chain']>().toEqualTypeOf<
      (doc: Doc, opts?: { alt?: string }) => void
    >();
    expectTypeOf<MapContext['setBusinessRef']>().toEqualTypeOf<(ref: string) => void>();
  });

  it('section-10 AC1 MapContext host services', () => {
    expectTypeOf<MapContext['codes']>().toEqualTypeOf<{
      lookup(list: string, key: string, column?: string): string | null;
      reverse(list: string, value: string, column?: string): string | null;
      require(list: string, key: string, column?: string): string;
    }>();
    expectTypeOf<MapContext['counters']>().toEqualTypeOf<{
      next(key: string, opts?: { pad?: number; reset?: 'never' | 'daily' | 'yearly' }): string;
    }>();
    expectTypeOf<MapContext['state']['get']>().toEqualTypeOf<
      <T = unknown>(ns: string, key: string) => T | null
    >();
    expectTypeOf<MapContext['state']['set']>().toEqualTypeOf<
      (ns: string, key: string, value: unknown, opts?: { ttlSeconds?: number }) => void
    >();
    expectTypeOf<MapContext['state']['delete']>().toEqualTypeOf<
      (ns: string, key: string) => void
    >();
    expectTypeOf<keyof MapContext['state']>().toEqualTypeOf<'get' | 'set' | 'delete'>();
    expectTypeOf<MapContext['log']>().toEqualTypeOf<{
      info(msg: string, data?: object): void;
      warn(msg: string, data?: object): void;
    }>();
    expectTypeOf<MapContext['fmt']>().toEqualTypeOf<{
      date(v: string | null, from: string, to: string): string | null;
      decimal(v: string | null, places: number): string | null;
      pad(v: string, len: number, ch?: string, side?: 'left' | 'right'): string;
    }>();
  });

  it('section-10 AC1 REQ-SCR-004 AC7 ctx.now returns an ISO string, not a Date', () => {
    expectTypeOf<MapContext['now']>().toEqualTypeOf<() => string>();
  });

  it('section-10 AC1 AC5 skip and fail return never', () => {
    expectTypeOf<MapContext['skip']>().toEqualTypeOf<(reason: string) => never>();
    expectTypeOf<MapContext['fail']>().toEqualTypeOf<(code: string, message: string) => never>();
  });

  it('section-10 AC5 code after ctx.fail narrows a nullable node', () => {
    const check = (lin: DocNode, ctx: MapContext): DocNode => {
      const qty = lin.one('QTY[C186.6063=21]');
      if (!qty) ctx.fail('NO_ORDER_QTY', 'no ordered quantity');
      expectTypeOf(qty).toEqualTypeOf<DocNode>();
      return qty;
    };
    expectTypeOf(check).returns.toEqualTypeOf<DocNode>();
  });

  it('Q-014 CR-043 supporting types', () => {
    expectTypeOf<Editype>().toEqualTypeOf<
      | 'edifact'
      | 'x12'
      | 'xml'
      | 'json'
      | 'csv'
      | 'fixed'
      | 'raw'
      | 'idoc'
      | 'tradacoms'
      | 'xlsx'
      | 'template'
    >();
    expectTypeOf<PartnerInfo>().toHaveProperty('code').toEqualTypeOf<string>();
    expectTypeOf<PartnerInfo>().toHaveProperty('name').toEqualTypeOf<string>();
    expectTypeOf<PartnerInfo>().toHaveProperty('attributes');
    expectTypeOf<Identifier>().toEqualTypeOf<{
      readonly qualifier: string;
      readonly value: string;
    }>();
    expectTypeOf<{ a: string; b: null; c: { d: number; e: Fields[] } }>().toExtend<Fields>();
    expectTypeOf<{ a: boolean }>().not.toExtend<Fields>();
  });

  it('REQ-CON-005 Decimal offers arithmetic, comparison and formatting', () => {
    expectTypeOf<Decimal['plus']>().returns.toEqualTypeOf<Decimal>();
    expectTypeOf<Decimal['times']>().returns.toEqualTypeOf<Decimal>();
    expectTypeOf<Decimal['comparedTo']>().returns.toEqualTypeOf<number>();
    expectTypeOf<Decimal['equals']>().returns.toEqualTypeOf<boolean>();
    expectTypeOf<Decimal['toFixed']>().returns.toEqualTypeOf<string>();
    expectTypeOf<Decimal['toString']>().returns.toEqualTypeOf<string>();
  });

  it('AC6 SDK Editype equals the WP-004 domain Editype', () => {
    expectTypeOf<Editype>().toEqualTypeOf<DomainEditype>();
  });
});
