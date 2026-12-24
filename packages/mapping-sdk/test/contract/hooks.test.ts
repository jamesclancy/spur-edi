// CR-030 hook entry points: type-level checks of the SDK declarations and the ScriptRuntime port.
// Vitest runs these as no-ops; `tsc` (the package typecheck task and test/compile.test.ts) enforces
// them. Every `@ts-expect-error` must find an error, or the unused directive fails compilation.
import type {
  HookFileInfoData,
  HookKind as PortHookKind,
  ScriptInput,
  ScriptResult,
} from '@spur/ports';
import { describe, expectTypeOf, it } from 'vitest';
import type {
  Doc,
  defineHook,
  EnvelopeOverrideHook,
  HookContext,
  HookDef,
  HookFileInfo,
  HookKind,
  MapContext,
  OutboundFilenameHook,
  RouteFilterHook,
} from '../../index.js';

/** Strips `readonly` so the SDK's read-only view compares to the port's plain data. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * Call sites are type-checked only: `defineHook` exists only inside the sandbox, so these bodies
 * are compiled by `tsc` and never run.
 */
function typeOnly(_check: (define: typeof defineHook) => void): void {}

describe('CR-030 hook SDK contract', () => {
  it('CR-030 REQ-SCR-012 HookKind lists the three hook kinds', () => {
    expectTypeOf<HookKind>().toEqualTypeOf<
      'outboundFilename' | 'routeFilter' | 'envelopeOverride'
    >();
    expectTypeOf<HookDef['kind']>().toEqualTypeOf<HookKind>();
  });

  it('CR-030 REQ-SCR-012 HookContext has no emit or state writes', () => {
    expectTypeOf<keyof HookContext>().toEqualTypeOf<
      'route' | 'partners' | 'envelope' | 'codes' | 'state' | 'log' | 'now' | 'fmt' | 'fail'
    >();
    expectTypeOf<keyof HookContext['state']>().toEqualTypeOf<'get'>();
    expectTypeOf<HookContext>().not.toHaveProperty('emit');
    expectTypeOf<HookContext>().not.toHaveProperty('chain');
    expectTypeOf<HookContext>().not.toHaveProperty('skip');
    expectTypeOf<HookContext>().not.toHaveProperty('newDoc');
    expectTypeOf<HookContext>().not.toHaveProperty('counters');
    expectTypeOf<HookContext>().not.toHaveProperty('setBusinessRef');
    expectTypeOf<HookContext['state']>().not.toHaveProperty('set');
    expectTypeOf<HookContext['state']>().not.toHaveProperty('delete');
  });

  it('CR-030 REQ-SCR-012 HookContext shares the read members of MapContext', () => {
    expectTypeOf<HookContext['route']>().toEqualTypeOf<MapContext['route']>();
    expectTypeOf<HookContext['partners']>().toEqualTypeOf<MapContext['partners']>();
    expectTypeOf<HookContext['envelope']>().toEqualTypeOf<MapContext['envelope']>();
    expectTypeOf<HookContext['codes']>().toEqualTypeOf<MapContext['codes']>();
    expectTypeOf<HookContext['state']['get']>().toEqualTypeOf<MapContext['state']['get']>();
    expectTypeOf<HookContext['log']>().toEqualTypeOf<MapContext['log']>();
    expectTypeOf<HookContext['now']>().toEqualTypeOf<() => string>();
    expectTypeOf<HookContext['fmt']>().toEqualTypeOf<MapContext['fmt']>();
    expectTypeOf<HookContext['fail']>().toEqualTypeOf<(code: string, message: string) => never>();
  });

  it('CR-030 REQ-SCR-012 hook shapes and their return types', () => {
    expectTypeOf<OutboundFilenameHook['filename']>().toEqualTypeOf<
      (file: HookFileInfo, ctx: HookContext) => string
    >();
    expectTypeOf<RouteFilterHook['matches']>().toEqualTypeOf<
      (doc: Doc, ctx: HookContext) => boolean
    >();
    expectTypeOf<EnvelopeOverrideHook['fields']>().toEqualTypeOf<
      (doc: Doc, ctx: HookContext) => Record<string, string>
    >();
    expectTypeOf<HookDef>().toEqualTypeOf<
      OutboundFilenameHook | RouteFilterHook | EnvelopeOverrideHook
    >();
    expectTypeOf<keyof HookFileInfo>().toEqualTypeOf<
      | 'editype'
      | 'messageType'
      | 'artifactId'
      | 'controlRef'
      | 'businessRef'
      | 'filenameHint'
      | 'templateName'
    >();
  });

  it('CR-030 REQ-SCR-012 defineHook keeps the literal kind of each correct shape', () =>
    typeOnly((defineHook) => {
      const filename = defineHook({
        kind: 'outboundFilename',
        filename: (file, ctx) => `${file.messageType}-${file.controlRef ?? ctx.now()}.edi`,
      });
      const filter = defineHook({
        kind: 'routeFilter',
        matches: (doc) => doc.value('BGM', '1004') !== null,
      });
      const override = defineHook({
        kind: 'envelopeOverride',
        fields: (_doc, ctx) => ({ ISA06: ctx.partners.from.code }),
      });
      expectTypeOf(filename.kind).toEqualTypeOf<'outboundFilename'>();
      expectTypeOf(filter.kind).toEqualTypeOf<'routeFilter'>();
      expectTypeOf(override.kind).toEqualTypeOf<'envelopeOverride'>();
      expectTypeOf(filename).toExtend<OutboundFilenameHook>();
      expectTypeOf(filter).toExtend<RouteFilterHook>();
      expectTypeOf(override).toExtend<EnvelopeOverrideHook>();
    }));

  it('CR-030 REQ-SCR-012 wrong return types and mismatched kinds fail type-checking', () =>
    typeOnly((defineHook) => {
      // @ts-expect-error a filename hook returns a string, not a number
      defineHook({ kind: 'outboundFilename', filename: () => 42 });
      // @ts-expect-error a route filter returns a boolean, not a string
      defineHook({ kind: 'routeFilter', matches: () => 'yes' });
      const numeric = (): Record<string, number> => ({ ISA06: 1 });
      // @ts-expect-error envelope overrides map addresses to strings, not numbers
      defineHook({ kind: 'envelopeOverride', fields: numeric });
      // @ts-expect-error kind 'routeFilter' needs `matches`, not `filename`
      defineHook({ kind: 'routeFilter', filename: () => 'out.edi' });
      // @ts-expect-error kind 'outboundFilename' needs `filename`, not `fields`
      defineHook({ kind: 'outboundFilename', fields: () => ({}) });
      // @ts-expect-error 'translate' is not a hook kind
      defineHook({ kind: 'translate', matches: () => true });
    }));

  it('CR-030 REQ-SCR-012 hooks cannot call the write members of a mapping context', () =>
    typeOnly((defineHook) => {
      defineHook({
        kind: 'routeFilter',
        matches: (doc, ctx) => {
          // @ts-expect-error hooks have no counters (REQ-SCR-012)
          ctx.counters.next('invoice');
          // @ts-expect-error hooks have no state writes (REQ-SCR-012)
          ctx.state.set('ns', 'key', 1);
          // @ts-expect-error hooks cannot emit documents (CR-030 "Limits")
          ctx.emit(doc);
          return ctx.state.get<string>('ns', 'key') !== null;
        },
      });
    }));
});

describe('CR-030 hook port contract', () => {
  it('CR-030 REQ-SCR-012 HookKind in the port equals HookKind in the SDK', () => {
    expectTypeOf<PortHookKind>().toEqualTypeOf<HookKind>();
  });

  it('CR-030 REQ-SCR-012 HookFileInfoData carries the fields of HookFileInfo as plain data', () => {
    expectTypeOf<HookFileInfoData>().toEqualTypeOf<Mutable<HookFileInfo>>();
  });

  it('CR-030 REQ-SCR-012 ScriptInput.hook and ScriptResult.hookValue are optional', () => {
    expectTypeOf<ScriptInput['hook']>().toEqualTypeOf<
      { kind: PortHookKind; file?: HookFileInfoData } | undefined
    >();
    expectTypeOf<ScriptResult['hookValue']>().toEqualTypeOf<
      string | boolean | Record<string, string> | undefined
    >();
    // Each hook's return type fits the port's hookValue.
    expectTypeOf<ReturnType<OutboundFilenameHook['filename']>>().toExtend<
      NonNullable<ScriptResult['hookValue']>
    >();
    expectTypeOf<ReturnType<RouteFilterHook['matches']>>().toExtend<
      NonNullable<ScriptResult['hookValue']>
    >();
    expectTypeOf<ReturnType<EnvelopeOverrideHook['fields']>>().toExtend<
      NonNullable<ScriptResult['hookValue']>
    >();
  });
});
