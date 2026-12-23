import type {
  CompiledMappingBundle,
  CounterCall,
  ScriptChainedDocument,
  ScriptHost,
  SideEffects,
  StateWrite,
} from '@spur/ports';
import { JobReads, type ScriptReads, stateId } from './reads.ts';

/** One translation of an input document: its own (depth 0), or one `ctx.chain` asked for. */
export interface ChainStep {
  readonly document: ScriptChainedDocument;
  /** Which chained document was followed at each hop. Empty for the input document itself. */
  readonly path: readonly number[];
  /** The mapping that chained the document. */
  readonly chainedBy?: CompiledMappingBundle;
  /** Reference of the chaining run, for outputs that get none of their own. */
  readonly businessRef?: string | undefined;
}

/** Error details that name the position in the chain. The input's own mapping is step 1. */
export const chainDetails = ({ path }: ChainStep) =>
  path.length === 0 ? {} : { chainStep: path.length + 1, chainPath: [...path] };

/**
 * The side effects of all translations of one input document. They are committed for the input in
 * one transaction, or dropped together. A step reads the counters and state of the steps before it.
 */
export class ChainEffects {
  /** The job's reads, with the side effects of this chain on top. */
  readonly reads: JobReads;
  readonly #counters: CounterCall[] = [];
  readonly #calls = new Map<string, number>();
  readonly #state = new Map<string, StateWrite>();

  constructor(store: ScriptReads, readTimeoutMillis: number) {
    this.reads = new JobReads(store, readTimeoutMillis);
  }

  /**
   * Allocations are keyed by artifact, counter and call index (REQ-SCR-007), and every run counts
   * its calls from 0. The calls of a step follow those of the steps before it.
   */
  host(host: ScriptHost): ScriptHost {
    const { read, allocation } = host.counters;
    return {
      ...host,
      counters: {
        read,
        allocation: (artifactId, key, callIndex) =>
          allocation(artifactId, key, this.#callsOf(key) + callIndex),
      },
    };
  }

  /** Adds what one step did, after its run. */
  add({ counters, state }: SideEffects): void {
    const calls = counters.map((call) => ({
      ...call,
      callIndex: this.#callsOf(call.key) + call.callIndex,
    }));
    for (const { key } of calls) this.#calls.set(key, this.#callsOf(key) + 1);
    this.#counters.push(...calls);
    this.reads.add({ counters, state });
    for (const write of state) {
      const id = stateId(write.namespace, write.key);
      // A commit writes each key once: the last write, on the version the first step read.
      const { expectVersion } = this.#state.get(id) ?? write;
      this.#state.set(id, { ...write, expectVersion });
    }
  }

  get all(): SideEffects {
    return { counters: this.#counters, state: [...this.#state.values()] };
  }

  /** Items of the commit: one per state key, one per counter call and one per counter. */
  get items(): number {
    return this.#state.size + this.#counters.length + this.#calls.size;
  }

  #callsOf(key: string): number {
    return this.#calls.get(key) ?? 0;
  }
}
