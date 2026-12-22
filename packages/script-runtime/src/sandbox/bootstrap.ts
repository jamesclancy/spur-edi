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
 * `input.randomSeed` (REQ-SCR-004, REQ-SCR-009). Other built-ins are standard ECMAScript.
 */
export function bootstrapSource(nowMs: number, seed: readonly number[]): string {
  return `(function (nowMs, seed) {
  'use strict';
  const RealDate = globalThis.Date;
  const Date = function Date(...args) {
    if (new.target === undefined) return new RealDate(nowMs).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [nowMs] : args, new.target);
  };
  Date.prototype = RealDate.prototype;
  Object.defineProperty(RealDate.prototype, 'constructor', { value: Date, writable: true, configurable: true });
  for (const key of ['parse', 'UTC']) {
    Object.defineProperty(Date, key, { value: RealDate[key], writable: true, configurable: true });
  }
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
  const S = String;
  const stringify = JSON.stringify;
  const text = (read) => { try { const v = read(); return v === undefined ? undefined : S(v); } catch { return undefined; } };
  function describe(e) {
    const isObject = e !== null && (typeof e === 'object' || typeof e === 'function');
    if (!isObject) return stringify({});
    return stringify({ name: text(() => e.name), message: text(() => e.message), stack: text(() => e.stack), code: text(() => e.code) });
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
