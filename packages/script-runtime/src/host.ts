import { SpurError } from '@spur/domain';
import type {
  Clock,
  CompiledCodeList,
  CompiledConfig,
  ScriptHost,
  ScriptLogEntry,
  StateEntry,
  TrackingStore,
} from '@spur/ports';
import { z } from 'zod';

// The ScriptHost a translate job gives the sandbox for one artifact (WP-204). Every method reads:
// code lists come from the tenant's config snapshot (REQ-CL-003), counters, allocations and state
// from the TrackingStore, time from the Clock port (REQ-CON-006). Writes never happen here; the
// sandbox buffers them in ScriptResult.sideEffects and the translate stage commits them with
// TrackingStore.commitSideEffects (REQ-SCR-006).

/** The structured logger the host writes script log entries to (adapters-local `Logger` fits). */
export interface ScriptHostLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

export interface ScriptHostOptions {
  tenantId: string;
  /** The input artifact; counter allocations are read for it (REQ-SCR-007). */
  artifactId: string;
  /** The tenant's config snapshot; only `codeLists` is read. */
  config: Pick<CompiledConfig, 'codeLists'>;
  /** Read methods only: `getCounter`, `listCounterAllocations` and `getState`. */
  tracking: Pick<TrackingStore, 'getCounter' | 'listCounterAllocations' | 'getState'>;
  clock: Clock;
  logger: ScriptHostLogger;
}

const fn = z.custom<(...args: never[]) => unknown>((v) => typeof v === 'function');
const id = z.string().min(1);

const optionsSchema = z.object({
  tenantId: id,
  artifactId: id,
  config: z.object({
    codeLists: z.array(
      z.object({
        code: z.string(),
        columns: z.array(z.string()),
        entries: z.record(z.string(), z.record(z.string(), z.string())),
      }),
    ),
  }),
  tracking: z.object({ getCounter: fn, listCounterAllocations: fn, getState: fn }),
  clock: z.object({ now: fn }),
  logger: z.object({ info: fn, warn: fn }),
});

/** Code lookups over one snapshot list, with reverse indexes built on first use. */
class CodeList {
  private readonly reverseIndex = new Map<string, Map<string, string>>();
  private readonly list: Pick<CompiledCodeList, 'columns' | 'entries'>;

  constructor(list: Pick<CompiledCodeList, 'columns' | 'entries'>) {
    this.list = list;
  }

  /** The named column, or the list's first value column; null when the list has no such column. */
  private column(column: string | undefined): string | null {
    const name = column ?? this.list.columns[0];
    return name !== undefined && this.list.columns.includes(name) ? name : null;
  }

  lookup(key: string, column: string | undefined): string | null {
    const name = this.column(column);
    if (name === null || !Object.hasOwn(this.list.entries, key)) return null;
    const values = this.list.entries[key] as Record<string, string>;
    return Object.hasOwn(values, name) ? (values[name] as string) : null;
  }

  /** The first key, in snapshot order, whose column holds `value`. */
  reverse(value: string, column: string | undefined): string | null {
    const name = this.column(column);
    if (name === null) return null;
    let index = this.reverseIndex.get(name);
    if (index === undefined) {
      index = new Map();
      for (const [key, values] of Object.entries(this.list.entries)) {
        const v = Object.hasOwn(values, name) ? values[name] : undefined;
        if (v !== undefined && !index.has(v)) index.set(v, key);
      }
      this.reverseIndex.set(name, index);
    }
    return index.get(value) ?? null;
  }
}

/**
 * Builds the `ScriptHost` for one artifact's run (REQ-SCR-004). The run clock is read once, here,
 * so `now()` and the sandbox's `Date` stay fixed for the run (REQ-SCR-009). A missing code list or
 * column is a `null` lookup, not an error.
 */
export function createScriptHost(options: ScriptHostOptions): ScriptHost {
  const parsed = optionsSchema.safeParse(options);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(options)'))];
    throw new SpurError('CONFIG_INVALID', `Invalid script host options: ${fields.join(', ')}`, {
      details: { fields },
    });
  }
  const { tenantId, artifactId, config, tracking, clock, logger } = options;

  const lists = new Map<string, CodeList>();
  for (const list of config.codeLists) {
    // Codes are unique in a snapshot; the first list wins if they were not.
    if (!lists.has(list.code)) lists.set(list.code, new CodeList(list));
  }

  const nowDate = clock.now();
  if (!(nowDate instanceof Date) || Number.isNaN(nowDate.getTime())) {
    throw new SpurError('CONFIG_INVALID', 'The clock did not return a valid Date');
  }
  const now = nowDate.toISOString();

  // Allocations already recorded for an artifact, loaded once (REQ-SCR-007).
  const allocations = new Map<string, Promise<Map<string, bigint>>>();
  const allocationsOf = (artifact: string) => {
    let loaded = allocations.get(artifact);
    if (loaded === undefined) {
      loaded = tracking
        .listCounterAllocations(tenantId, artifact)
        .then((list) => new Map(list.map((a) => [`${a.key}\u0000${a.callIndex}`, a.value])));
      // A failed read is not cached: the run ends with INTERNAL and a retry reads again.
      loaded.catch(() => allocations.delete(artifact));
      allocations.set(artifact, loaded);
    }
    return loaded;
  };

  return Object.freeze({
    codes: Object.freeze({
      lookup: (list: string, key: string, column?: string): string | null =>
        lists.get(list)?.lookup(key, column) ?? null,
      reverse: (list: string, value: string, column?: string): string | null =>
        lists.get(list)?.reverse(value, column) ?? null,
    }),
    counters: Object.freeze({
      read: (key: string): Promise<bigint | null> => tracking.getCounter(tenantId, key),
      allocation: async (artifact: string, key: string, callIndex: number) =>
        (await allocationsOf(artifact)).get(`${key}\u0000${callIndex}`) ?? null,
    }),
    state: Object.freeze({
      get: (namespace: string, key: string): Promise<StateEntry | null> =>
        tracking.getState(tenantId, namespace, key),
    }),
    now: (): string => now,
    /**
     * Script log text may quote the document, so only its shape reaches the structured logger
     * (REQ-CON-008); the entry itself stays in `ScriptResult.logs`.
     */
    log(entry: ScriptLogEntry): void {
      const data = {
        tenantId,
        artifactId,
        messageLength: entry.message.length,
        dataFields: entry.data === undefined ? 0 : Object.keys(entry.data).length,
      };
      if (entry.level === 'warn') logger.warn('Mapping script warning', data);
      else logger.info('Mapping script log entry', data);
    },
  });
}
