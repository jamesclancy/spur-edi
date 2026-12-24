import { SpurError } from '@spur/domain';
import type { SideEffects, StateEntry } from '@spur/ports';
import type { ScriptHostOptions } from '@spur/script-runtime';

export type ScriptReads = ScriptHostOptions['tracking'];

/**
 * What the mappings of one job read from the tracking store.
 *
 * - Every read times out and rejects, well before the runtime gives up on it (Q-248).
 * - Side effects are committed after the last document of the job, so a document must see those of
 *   the documents before it. Otherwise two documents of one chunk that use the same counter would
 *   compute the same number, and the commit would fail on every attempt.
 */
export class JobReads implements ScriptReads {
  readonly #store: ScriptReads;
  readonly #timeoutMillis: number;
  readonly #counters = new Map<string, bigint>();
  /** Null is an entry an earlier document deleted. */
  readonly #state = new Map<string, StateEntry | null>();

  constructor(store: ScriptReads, timeoutMillis: number) {
    this.#store = store;
    this.#timeoutMillis = timeoutMillis;
  }

  /** Records the side effects of a document that will be committed, in commit order. */
  add({ counters, state }: SideEffects): void {
    for (const { key, value } of counters) {
      if (value > (this.#counters.get(key) ?? 0n)) this.#counters.set(key, value);
    }
    for (const write of state) {
      const { namespace, key } = write;
      this.#state.set(
        stateId(namespace, key),
        write.op === 'delete'
          ? null
          : { namespace, key, value: write.value, version: (write.expectVersion ?? 0) + 1 },
      );
    }
  }

  async getCounter(tenantId: string, key: string): Promise<bigint | null> {
    const stored = await this.#bounded(this.#store.getCounter(tenantId, key));
    const pending = this.#counters.get(key);
    // The store is ahead when a re-run replays a number and other jobs have moved on since.
    return pending !== undefined && pending > (stored ?? 0n) ? pending : stored;
  }

  listCounterAllocations(tenantId: string, artifactId: string) {
    return this.#bounded(this.#store.listCounterAllocations(tenantId, artifactId));
  }

  async getState(tenantId: string, namespace: string, key: string): Promise<StateEntry | null> {
    const pending = this.#state.get(stateId(namespace, key));
    if (pending !== undefined) return pending;
    return this.#bounded(this.#store.getState(tenantId, namespace, key));
  }

  async #bounded<T>(read: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new SpurError('INTERNAL', 'A tracking store read timed out')),
        this.#timeoutMillis,
      );
    });
    try {
      return await Promise.race([read, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export const stateId = (namespace: string, key: string): string => JSON.stringify([namespace, key]);
