import type { MapContext } from '../../index.js';
import { fmt } from './fmt.ts';
import type { SdkHost } from './run.ts';
import { mappingError } from './values.ts';

// `ctx.codes`, `ctx.counters`, `ctx.state`, `ctx.log`, `ctx.now()` and `ctx.fmt` (section 10,
// WP-204). Each checks the script's arguments and calls the host only through the WP-202 bridge,
// which reads through `ScriptHost`, buffers counter calls and state writes (REQ-SCR-006), numbers
// counter calls per key and reuses an artifact's earlier allocations (REQ-SCR-007), and refuses
// writes from hooks (REQ-SCR-012). Nothing here writes to a store.

/** `StateEntry.value`: at most 64 KB serialized (REQ-ST-001). */
export const MAX_STATE_VALUE_BYTES = 65_536;

/** UTF-8 length of `text`, counting a lone surrogate as the 3 bytes of U+FFFD. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c < 0xdc00 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function name(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw mappingError(`${what} must be a non-empty string`);
  }
  return value;
}

function optionalName(value: unknown, what: string): string | undefined {
  return value === undefined ? undefined : name(value, what);
}

function options(opts: unknown, what: string): Record<string, unknown> {
  if (opts === undefined || opts === null) return {};
  if (typeof opts !== 'object') throw mappingError(`The ${what} options must be an object`);
  return opts as Record<string, unknown>;
}

function json(value: unknown, what: string): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (text === undefined) throw mappingError(`${what} must be a JSON value`);
  return text;
}

/**
 * The counter key for a reset period: `key@CCYYMMDD` daily, `key@CCYY` yearly, from the run
 * clock's UTC date, so a new period starts again at 1 (REQ-CNT-001).
 */
// SPEC-Q-240: the spec names no suffix form.
export function periodKey(
  key: string,
  reset: 'never' | 'daily' | 'yearly',
  nowIso: string,
): string {
  if (reset === 'never') return key;
  const day = nowIso.slice(0, 10).replaceAll('-', '');
  return `${key}@${reset === 'daily' ? day : day.slice(0, 4)}`;
}

/**
 * The context services. Hook bundles get the same functions; the bridge refuses their counter
 * allocations and state writes with a fatal MAPPING_ERROR (REQ-SCR-012).
 */
export function createServices(
  host: SdkHost,
): Pick<MapContext, 'codes' | 'counters' | 'state' | 'log' | 'now' | 'fmt'> {
  const lookup = (list: unknown, key: unknown, column: unknown, fn: string) => {
    const l = name(list, `ctx.codes.${fn} list`);
    if (typeof key !== 'string') throw mappingError(`ctx.codes.${fn} key must be a string`);
    return { l, key, column: optionalName(column, `ctx.codes.${fn} column`) };
  };
  const codes: MapContext['codes'] = Object.freeze({
    lookup(list: string, key: string, column?: string): string | null {
      const a = lookup(list, key, column, 'lookup');
      return host.lookup(a.l, a.key, a.column);
    },
    reverse(list: string, value: string, column?: string): string | null {
      const a = lookup(list, value, column, 'reverse');
      return host.reverse(a.l, a.key, a.column);
    },
    require(list: string, key: string, column?: string): string {
      const a = lookup(list, key, column, 'require');
      const v = host.lookup(a.l, a.key, a.column);
      // Q-228 (decided): a miss is MAPPING_ERROR naming the list and the key.
      if (v === null) {
        throw mappingError(
          `Code list ${a.l} has no entry for key ${JSON.stringify(a.key)}${a.column === undefined ? '' : ` in column ${a.column}`}`,
        );
      }
      return v;
    },
  });

  const counters: MapContext['counters'] = Object.freeze({
    next(key: string, opts?: { pad?: number; reset?: 'never' | 'daily' | 'yearly' }): string {
      const k = name(key, 'ctx.counters.next key');
      // Tracking keys use `#` as their separator (section 7); `@` starts the reset suffix.
      if (/[#@]/.test(k)) throw mappingError('ctx.counters.next key must not contain # or @');
      const o = options(opts, 'ctx.counters.next');
      const pad = o.pad ?? 0;
      if (typeof pad !== 'number' || !Number.isInteger(pad) || pad < 0 || pad > 64) {
        throw mappingError('ctx.counters.next pad must be an integer from 0 to 64');
      }
      const reset = o.reset ?? 'never';
      if (reset !== 'never' && reset !== 'daily' && reset !== 'yearly') {
        throw mappingError("ctx.counters.next reset must be 'never', 'daily' or 'yearly'");
      }
      const value = host.counterNext(periodKey(k, reset, host.now()));
      return value.padStart(pad, '0');
    },
  });

  const state: MapContext['state'] = Object.freeze({
    get<T = unknown>(ns: string, key: string): T | null {
      const text = host.stateGet(
        name(ns, 'ctx.state.get namespace'),
        name(key, 'ctx.state.get key'),
      );
      return text === null ? null : (JSON.parse(text) as T);
    },
    set(ns: string, key: string, value: unknown, opts?: { ttlSeconds?: number }): void {
      const n = name(ns, 'ctx.state.set namespace');
      const k = name(key, 'ctx.state.set key');
      const text = json(value, 'A state value');
      if (utf8Length(text) > MAX_STATE_VALUE_BYTES) {
        throw mappingError(
          `A state value is limited to ${MAX_STATE_VALUE_BYTES} bytes serialized (REQ-ST-001)`,
        );
      }
      const ttl = options(opts, 'ctx.state.set').ttlSeconds;
      if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl <= 0)) {
        throw mappingError('ctx.state.set ttlSeconds must be a positive integer');
      }
      host.stateSet(n, k, text, ttl as number | undefined);
    },
    delete(ns: string, key: string): void {
      host.stateDelete(name(ns, 'ctx.state.delete namespace'), name(key, 'ctx.state.delete key'));
    },
  });

  const entry = (level: 'info' | 'warn') => (msg: string, data?: object) => {
    if (typeof msg !== 'string') throw mappingError(`ctx.log.${level} message must be a string`);
    if (data === undefined) return host.log(level, msg);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw mappingError(`ctx.log.${level} data must be an object`);
    }
    host.log(level, msg, json(data, `ctx.log.${level} data`));
  };
  const log: MapContext['log'] = Object.freeze({ info: entry('info'), warn: entry('warn') });

  return { codes, counters, state, log, now: (): string => host.now(), fmt };
}
