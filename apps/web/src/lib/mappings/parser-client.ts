// The Visual tab's side of the parse worker (WP-835, Q-970). The worker, and the TypeScript
// compiler in its chunk, start on the first parse, not when the studio loads. Replies carry the
// request id, so a slow reply never answers a newer request.
import type { Parsed, ParseRequest, ParseResponse } from './visual';

export interface MappingParser {
  parse(source: string): Promise<Parsed>;
  dispose(): void;
}

const failed = (reason: string): Parsed => ({ ok: false, reason });

export function createParser(): MappingParser {
  let worker: Worker | null = null;
  let next = 0;
  let closed = false;
  const pending = new Map<number, (result: Parsed) => void>();

  const settleAll = (result: Parsed) => {
    for (const resolve of pending.values()) resolve(result);
    pending.clear();
  };

  const start = (): Worker => {
    const w = new Worker(new URL('../../components/mappings/parse.worker.ts', import.meta.url), {
      type: 'module',
    });
    w.onmessage = (event: MessageEvent<ParseResponse>) => {
      const { id, result } = event.data;
      pending.get(id)?.(result);
      pending.delete(id);
    };
    w.onerror = () => {
      // The chunk did not load or the worker died: the next parse starts a fresh one.
      settleAll(failed('the parser could not be loaded'));
      w.terminate();
      worker = null;
    };
    return w;
  };

  return {
    parse(source) {
      if (closed) return Promise.resolve(failed('the parser was closed'));
      if (typeof Worker !== 'function') {
        return Promise.resolve(failed('this browser cannot run the parser'));
      }
      worker ??= start();
      next += 1;
      const id = next;
      const result = new Promise<Parsed>((resolve) => pending.set(id, resolve));
      const request: ParseRequest = { id, source };
      worker.postMessage(request);
      return result;
    },
    dispose() {
      closed = true;
      settleAll(failed('the parser was closed'));
      worker?.terminate();
      worker = null;
    },
  };
}
