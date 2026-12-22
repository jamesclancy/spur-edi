// The minimal SDK prelude: enough of `@spur/mapping-sdk` (section 10) to run and test the host
// until WP-203 and WP-204 ship the real `Doc`, `DocNode` and `MapContext`. Paths are `/`-joined
// record names without qualifiers; `fmt` and counter resets are not implemented. The README
// documents the prelude slot this fills.

/** JavaScript source of the minimal prelude, evaluated in each fresh context. */
export const MINIMAL_PRELUDE = `(function () {
  'use strict';
  const host = globalThis.__spurHost;
  class Stop { constructor(outcome) { this.outcome = outcome; } }
  const coded = (code, message) => { const e = new Error(message); e.code = code; return e; };
  const segments = (path) => String(path).split('/').filter((s) => s.length > 0);
  const fields = (input) => {
    const f = {};
    for (const [k, v] of Object.entries(input ?? {})) if (v !== null && v !== undefined) f[k] = String(v);
    return f;
  };
  const children = (n) => (n.c ??= []);
  function find(n, path) {
    let at = n;
    for (const rec of segments(path)) {
      at = (at.c ?? []).find((c) => c.rec === rec);
      if (at === undefined) return undefined;
    }
    return at;
  }
  function findAll(n, path) {
    const parts = segments(path);
    const last = parts.pop();
    const parent = find(n, parts.join('/'));
    return parent === undefined ? [] : (parent.c ?? []).filter((c) => c.rec === last);
  }
  function make(n, path, f) {
    const parts = segments(path);
    const last = parts.pop();
    let at = n;
    for (const rec of parts) {
      let next = (at.c ?? []).find((c) => c.rec === rec);
      if (next === undefined) { next = { rec, f: {} }; children(at).push(next); }
      at = next;
    }
    const created = { rec: last, f: fields(f) };
    children(at).push(created);
    return created;
  }
  function wrap(n) {
    const self = {
      get rec() { return n.rec; },
      get(field) { const v = n.f[field]; return typeof v === 'string' ? v : null; },
      set(field, value) { if (value === null || value === undefined) delete n.f[field]; else n.f[field] = String(value); return self; },
      one(path) { const c = find(n, path); return c === undefined ? null : wrap(c); },
      all(path) { return findAll(n, path).map(wrap); },
      add(path, f) { return wrap(make(n, path, f)); },
    };
    return self;
  }
  function doc(editype, messageType, tree) {
    const root = wrap(tree);
    return {
      editype, messageType, tree,
      one: root.one, all: root.all, add: root.add,
      count(path) { return findAll(tree, path).length; },
      value(path, field) { const c = root.one(path); return c === null ? null : c.get(field); },
      require(path, field) {
        const v = this.value(path, field);
        if (v === null) throw coded('FIELD_MISSING', 'Field ' + field + ' is missing at ' + path);
        return v;
      },
      set(path, f) {
        const c = find(tree, path);
        if (c === undefined) return wrap(make(tree, path, f));
        Object.assign(c.f, fields(f));
        return wrap(c);
      },
    };
  }
  const pick = (opts, keys) => {
    const out = {};
    for (const k of keys) if (opts && typeof opts[k] === 'string') out[k] = opts[k];
    return out;
  };
  const out = (d, extra) => ({ editype: d.editype, messageType: d.messageType, tree: d.tree, ...extra });
  globalThis.__spurSdk = { defineMapping: (def) => def };
  globalThis.__spurPrelude = {
    run(mapping, inputJson) {
      const input = JSON.parse(inputJson);
      const outputs = [], emitted = [], chained = [];
      let businessRef;
      const limit = (message) => coded('MAPPING_LIMIT', message);
      const ctx = Object.freeze({
        route: input.context.route,
        partners: input.context.partners,
        envelope: input.context.envelope,
        newDoc(target) { const t = target ?? mapping.to; return doc(t.editype, t.messageType, { rec: 'ROOT', f: {} }); },
        emit(d, opts) {
          emitted.push(out(d, pick(opts, ['toPartner', 'businessRef', 'filenameHint'])));
          if (outputs.length + emitted.length > input.limits.maxOutputDocuments) {
            throw limit('The mapping produced more than ' + input.limits.maxOutputDocuments + ' output documents (limit maxOutputDocuments)');
          }
        },
        chain(d, opts) {
          if (input.chainDepth >= input.limits.maxChainDepth) {
            throw limit('ctx.chain at chain depth ' + input.chainDepth + ' exceeds the limit of ' + input.limits.maxChainDepth + ' (limit maxChainDepth)');
          }
          chained.push(out(d, pick(opts, ['alt'])));
        },
        setBusinessRef(ref) { businessRef = String(ref); },
        codes: {
          lookup: (list, key, column) => host.lookup(list, key, column),
          reverse: (list, value, column) => host.reverse(list, value, column),
          require(list, key, column) {
            const v = host.lookup(list, key, column);
            if (v === null) throw new Error('Code ' + key + ' is not in code list ' + list);
            return v;
          },
        },
        counters: {
          next(key, opts) { const v = host.counterNext(key); return opts && opts.pad ? v.padStart(opts.pad, '0') : v; },
        },
        state: {
          get(ns, key) { const j = host.stateGet(ns, key); return j === null ? null : JSON.parse(j); },
          set(ns, key, value, opts) { host.stateSet(ns, key, JSON.stringify(value), opts ? opts.ttlSeconds : undefined); },
          delete(ns, key) { host.stateDelete(ns, key); },
        },
        log: {
          info(msg, data) { host.log('info', String(msg), data === undefined ? undefined : JSON.stringify(data)); },
          warn(msg, data) { host.log('warn', String(msg), data === undefined ? undefined : JSON.stringify(data)); },
        },
        now: () => host.now(),
        skip(reason) { throw new Stop({ kind: 'skip', reason: String(reason) }); },
        fail(code, message) { throw new Stop({ kind: 'fail', tenantCode: String(code), message: String(message) }); },
      });
      const d = input.document;
      let outcome = { kind: 'ok' };
      try {
        const result = mapping.map(doc(d.editype, d.messageType, d.tree), ctx);
        for (const r of result === undefined || result === null ? [] : Array.isArray(result) ? result : [result]) outputs.push(out(r, {}));
      } catch (e) {
        if (!(e instanceof Stop)) throw e;
        outcome = e.outcome;
      }
      const result = { outcome, outputs, emitted, chained };
      if (businessRef !== undefined) result.businessRef = businessRef;
      return JSON.stringify(result);
    },
  };
})();`;
