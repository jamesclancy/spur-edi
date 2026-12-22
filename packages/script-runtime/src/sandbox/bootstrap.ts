import { createHash } from 'node:crypto';

// Host-owned scripts evaluated in every fresh context (REQ-SCR-004). The bootstrap runs before
// the prelude; the seal runs after it and before the mapping bundle.

/** Four 32-bit words of SHA-256 over the seed: the state of the sandbox's `Math.random`. */
export function randomState(seed: string): number[] {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  return [0, 4, 8, 12].map((offset) => digest.readUInt32LE(offset));
}

/**
 * Replaces `Date` with one fixed to the run clock and `Math.random` with sfc32 seeded from
 * `input.randomSeed` (REQ-SCR-004, REQ-SCR-009). Local time is UTC: QuickJS reads the host's time
 * zone, so every local-time `Date` method, the component constructor and `Date.parse` of a string
 * without a zone are redefined over their UTC counterparts, and the string forms print UTC in
 * QuickJS's own formats (REQ-SCR-009). Other built-ins are standard ECMAScript.
 */
export function bootstrapSource(nowMs: number, seed: readonly number[]): string {
  return `(function (nowMs, seed) {
  'use strict';
  const RealDate = globalThis.Date;
  const P = RealDate.prototype;
  const { getTime, setTime } = P;
  const realParse = RealDate.parse;
  const realUTC = RealDate.UTC;
  const trunc = Math.trunc;
  const define = (target, key, value) =>
    Object.defineProperty(target, key, { value, writable: true, configurable: true });
  // Local time is UTC: each local getter and setter is its UTC counterpart.
  for (const name of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']) {
    const get = P['getUTC' + name];
    define(P, 'get' + name, { ['get' + name]() { return get.call(this); } }['get' + name]);
    if (name === 'Day') continue;
    const set = P['setUTC' + name];
    define(P, 'set' + name, { ['set' + name](...args) { return set.apply(this, args); } }['set' + name]);
  }
  const utc = (d) => {
    const t = getTime.call(d);
    if (t !== t) return undefined;
    return [P.getUTCFullYear, P.getUTCMonth, P.getUTCDate, P.getUTCDay, P.getUTCHours, P.getUTCMinutes, P.getUTCSeconds].map((f) => f.call(d));
  };
  define(P, 'getTimezoneOffset', function getTimezoneOffset() { const t = getTime.call(this); return t !== t ? NaN : 0; });
  const getUTCFullYear = P.getUTCFullYear;
  const setUTCFullYear = P.setUTCFullYear;
  if (typeof P.getYear === 'function') {
    define(P, 'getYear', function getYear() { return getUTCFullYear.call(this) - 1900; });
    define(P, 'setYear', function setYear(year) {
      const y = +year;
      if (y !== y) return setTime.call(this, NaN);
      const whole = trunc(y);
      if (getTime.call(this) !== getTime.call(this)) setTime.call(this, 0);
      return setUTCFullYear.call(this, whole >= 0 && whole <= 99 ? 1900 + whole : y);
    });
  }
  // QuickJS's own formats, as it prints them with TZ=UTC.
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p2 = (n) => (n < 10 ? '0' : '') + n;
  const year = (y) => (y < 0 ? '-' + String(-y).padStart(4, '0') : String(y).padStart(4, '0'));
  const dateText = ([y, m, d, wd]) => DAYS[wd] + ' ' + MONTHS[m] + ' ' + p2(d) + ' ' + year(y);
  const timeText = ([, , , , h, mi, s]) => p2(h) + ':' + p2(mi) + ':' + p2(s) + ' GMT+0000';
  const localDate = ([y, m, d]) => p2(m + 1) + '/' + p2(d) + '/' + year(y);
  const localTime = ([, , , , h, mi, s]) => p2(h % 12 || 12) + ':' + p2(mi) + ':' + p2(s) + (h < 12 ? ' AM' : ' PM');
  const formats = {
    toString: (u) => dateText(u) + ' ' + timeText(u),
    toDateString: dateText,
    toTimeString: timeText,
    toLocaleString: (u) => localDate(u) + ', ' + localTime(u),
    toLocaleDateString: localDate,
    toLocaleTimeString: localTime,
  };
  for (const [name, format] of Object.entries(formats)) {
    define(P, name, { [name]() { const u = utc(this); return u === undefined ? 'Invalid Date' : format(u); } }[name]);
  }
  const toString = P.toString;
  // A date-time string without a zone is local time, here UTC, and is parsed with a UTC zone
  // appended so the host's offset is never read (REQ-SCR-009). A string QuickJS reads as zoned
  // parses as it is, and so do the ISO date-only forms, which ECMAScript reads as UTC. A zone is
  // a name QuickJS knows (GMT, UTC, UT, Z, the US and European abbreviations) or a numeric offset
  // after the time; parenthesised comments are ignored, as QuickJS ignores them.
  const reTest = RegExp.prototype.test;
  const strReplace = String.prototype.replace;
  const strTrim = String.prototype.trim;
  const ISO_DATE = /^[+-]?\\d{4,6}(?:-\\d\\d){0,2}$/;
  const ISO_DATE_TIME = /^[+-]?\\d{4,6}-\\d\\d-\\d\\dT/i;
  const COMMENT = /\\([^)]*\\)/g;
  const ZONE_NAME = /(?<![a-z])(?:GMT|UTC|UT|Z|[ECMP][SD]T|CES?T|EES?T|WES?T)(?![a-z])/i;
  const OFFSET = /\\d:\\d\\d(?::\\d\\d(?:[.,]\\d+)?)?\\s*(?:[ap]m)?\\s*[+-]\\d\\d(?::?\\d\\d)?(?!\\d)/i;
  function zoned(s) {
    const bare = strReplace.call(s, COMMENT, ' ');
    return reTest.call(ZONE_NAME, bare) || reTest.call(OFFSET, bare);
  }
  function parse(text) {
    const s = strTrim.call(String(text));
    const t = realParse(s);
    if (t !== t || reTest.call(ISO_DATE, s) || zoned(s)) return t;
    if (reTest.call(ISO_DATE_TIME, s)) return realParse(s + 'Z');
    return realParse(s + ' GMT');
  }
  function toPrimitive(v) {
    const exotic = v[Symbol.toPrimitive];
    if (exotic !== undefined && exotic !== null) {
      const r = exotic.call(v, 'default');
      if (Object(r) !== r) return r;
    } else {
      for (const key of ['valueOf', 'toString']) {
        const method = v[key];
        if (typeof method !== 'function') continue;
        const r = method.call(v);
        if (Object(r) !== r) return r;
      }
    }
    throw new TypeError('Cannot convert object to primitive value');
  }
  function isDate(v) {
    try { getTime.call(v); return true; } catch { return false; }
  }
  const Date = function Date(...args) {
    if (new.target === undefined) return toString.call(new RealDate(nowMs));
    let value;
    if (args.length === 0) value = nowMs;
    else if (args.length > 1) value = realUTC(...args);
    else {
      let v = args[0];
      if (v !== null && (typeof v === 'object' || typeof v === 'function')) v = isDate(v) ? getTime.call(v) : toPrimitive(v);
      value = typeof v === 'string' ? parse(v) : v;
    }
    return Reflect.construct(RealDate, [value], new.target);
  };
  Date.prototype = P;
  define(P, 'constructor', Date);
  define(Date, 'parse', function parse_(text) { return parse(text); });
  Object.defineProperty(Date.parse, 'name', { value: 'parse' });
  define(Date, 'UTC', realUTC);
  Object.defineProperty(Date, 'now', { value: function now() { return nowMs; }, writable: true, configurable: true });
  Object.defineProperty(globalThis, 'Date', { value: Date, writable: true, configurable: true });
  let [a, b, c, d] = seed;
  function random() {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  }
  Object.defineProperty(Math, 'random', { value: random, writable: true, configurable: true });
  // Slots the host writes to: non-configurable data properties, so no script can turn them into
  // setters that would run while the host writes.
  for (const slot of ['__spurInput', '__spurError']) {
    Object.defineProperty(globalThis, slot, { value: undefined, writable: true, configurable: false, enumerable: false });
  }
  // Describes a thrown value as JSON inside the sandbox: its getters and traps run here, under
  // the script's limits, never in the host.
  // A getter that recurses until QuickJS's stack check fires is a stack breach (Q-235), even
  // though describe catches it.
  const S = String;
  const stringify = JSON.stringify;
  const getPrototypeOf = Object.getPrototypeOf;
  const internalError = globalThis.InternalError.prototype;
  let overflow = false;
  const isOverflow = (x) => {
    try { return x !== null && typeof x === 'object' && getPrototypeOf(x) === internalError && x.message === 'stack overflow'; } catch { return false; }
  };
  const text = (read) => { try { const v = read(); return v === undefined ? undefined : S(v); } catch (x) { if (isOverflow(x)) overflow = true; return undefined; } };
  function describe(e) {
    const isObject = e !== null && (typeof e === 'object' || typeof e === 'function');
    if (!isObject) return stringify({});
    overflow = false;
    const report = { name: text(() => e.name), message: text(() => e.message), stack: text(() => e.stack), code: text(() => e.code) };
    return stringify(overflow ? { name: 'InternalError', message: 'stack overflow' } : report);
  }
  Object.defineProperty(globalThis, '__spurDescribe', { value: describe, writable: false, configurable: false, enumerable: false });
})(${JSON.stringify(nowMs)}, ${JSON.stringify(seed)});`;
}

/**
 * Captures the prelude's entry and defines `__spurInvoke`, the one function the host calls, as a
 * non-writable global, so the mapping bundle cannot replace it or the bridge (`__spurHost`). It
 * returns a plain `{ kind, payload }` object: `result` with the prelude's JSON, or `thrown` with
 * the uncaught error's name, message, stack and `code`.
 */
export const SEAL_SOURCE = `(function () {
  'use strict';
  const host = globalThis.__spurHost;
  Object.freeze(host);
  Object.defineProperty(globalThis, '__spurHost', { value: host, writable: false, configurable: false, enumerable: false });
  const prelude = globalThis.__spurPrelude;
  const run = prelude !== null && typeof prelude === 'object' ? prelude.run : undefined;
  if (typeof run !== 'function') throw new TypeError('The SDK prelude defines no __spurPrelude.run');
  const describe = globalThis.__spurDescribe;
  function invoke(input) {
    try {
      const exports = globalThis.__spurMapping;
      const mapping = exports !== null && typeof exports === 'object' ? exports.default : undefined;
      if (mapping === null || typeof mapping !== 'object' || typeof mapping.map !== 'function') {
        throw new TypeError('The script has no default export from defineMapping with a map function');
      }
      const payload = run(mapping, input);
      if (typeof payload !== 'string') throw new TypeError('The SDK prelude returned no JSON text');
      return { kind: 'result', payload };
    } catch (e) {
      return { kind: 'thrown', payload: describe(e) };
    }
  }
  Object.defineProperty(globalThis, '__spurInvoke', { value: invoke, writable: false, configurable: false, enumerable: false });
})();`;
