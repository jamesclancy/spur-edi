import type { HookDef, HookKind, MappingDef } from '../../index.js';
import { mappingError } from './values.ts';

const EDITYPES: ReadonlySet<string> = new Set([
  'edifact',
  'x12',
  'xml',
  'json',
  'csv',
  'fixed',
  'raw',
  'idoc',
  'tradacoms',
  'xlsx',
  'template',
]);

/** True for a valid editype (Q-014, CR-043). */
export const isEditype = (value: unknown): boolean =>
  typeof value === 'string' && EDITYPES.has(value);

function checkType(value: unknown, what: string): void {
  const t = value as { editype?: unknown; messageType?: unknown } | null;
  if (typeof t !== 'object' || t === null || !isEditype(t.editype)) {
    throw mappingError(`defineMapping ${what}.editype must be one of the editypes`);
  }
  if (typeof t.messageType !== 'string' || t.messageType.length === 0) {
    throw mappingError(`defineMapping ${what}.messageType must be a non-empty string`);
  }
}

/** Section 10 `defineMapping`: checks the shape and returns its argument unchanged. */
export function defineMapping<From extends string = string, To extends string = string>(
  def: MappingDef<From, To>,
): MappingDef<From, To> {
  if (typeof def !== 'object' || def === null) throw mappingError('defineMapping needs an object');
  checkType(def.from, 'from');
  checkType(def.to, 'to');
  if (typeof def.map !== 'function') throw mappingError('defineMapping map must be a function');
  mappings.add(def);
  return def;
}

/** Each hook kind's own function (CR-030). */
export const HOOK_FUNCTIONS: Readonly<Record<HookKind, 'filename' | 'matches' | 'fields'>> =
  Object.freeze({
    outboundFilename: 'filename',
    routeFilter: 'matches',
    envelopeOverride: 'fields',
  });

/** True for one of the three hook kinds. */
export const isHookKind = (value: unknown): value is HookKind =>
  typeof value === 'string' && Object.hasOwn(HOOK_FUNCTIONS, value);

// What `defineMapping` and `defineHook` returned in this realm, so the hook entry can tell a
// `defineHook` result from an object that only looks like one (CR-030 "Port"). The prelude is
// evaluated in each fresh context, so these never outlive a document.
const mappings = new WeakSet<object>();
const hooks = new WeakSet<object>();

/** True when `value` came from `defineMapping`. */
export const isDefinedMapping = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && mappings.has(value);

/** True when `value` came from `defineHook`. */
export const isDefinedHook = (value: unknown): value is HookDef =>
  typeof value === 'object' && value !== null && hooks.has(value);

/**
 * CR-030 `defineHook`: checks the shape (an object, `kind` one of the three, the kind's function
 * present) and returns its argument unchanged.
 */
export function defineHook<H extends HookDef>(def: H): H {
  if (typeof def !== 'object' || def === null) throw mappingError('defineHook needs an object');
  const kind: unknown = def.kind;
  if (!isHookKind(kind)) {
    throw mappingError(
      "defineHook kind must be 'outboundFilename', 'routeFilter' or 'envelopeOverride'",
    );
  }
  const fn = HOOK_FUNCTIONS[kind];
  if (typeof (def as unknown as Record<string, unknown>)[fn] !== 'function') {
    throw mappingError(`defineHook ${fn} must be a function for a ${kind} hook`);
  }
  hooks.add(def);
  return def;
}
