import type { ArtifactIndexDoc, Run } from '@spur/ports';
import { percentile } from '../schedule.ts';

/** The fields of an artifact the lineage reads; tracking items and index documents both have them. */
export type TimedArtifact = Pick<
  ArtifactIndexDoc,
  | 'id'
  | 'kind'
  | 'direction'
  | 'stage'
  | 'status'
  | 'parentIds'
  | 'runId'
  | 'createdAt'
  | 'updatedAt'
>;

/** One outbound file sent from one inbound file (merge `none`), timed for NFR-03. */
export interface FileTiming {
  inboundId: string;
  outboundId: string;
  receivedAt: string;
  sentAt: string;
  scheduleWaitMs: number;
  /** Receive to sent, less the schedule wait. */
  latencyMs: number;
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface Lineage {
  /** Receive to sent of each single-source sent file whose inbound file is in the window. */
  latency: LatencySummary;
  /** Inbound files in the window: `file`, `in`, no parent (chunk files have one, Q-259). */
  inboundFiles: number;
  /** Inbound files with at least one outbound file sent from them. */
  sentFiles: number;
  /** Inbound files with no outbound file sent: lost or not yet delivered (NFR-02). */
  missing: number;
  /** Up to 20 ids of the missing inbound files, to look up in the console. */
  missingIds: string[];
  /** Sent outbound files made from more than one inbound file: not NFR-03 samples. */
  merged: number;
  /** Timed files without a `SENT` event, timed by their `updatedAt` instead (later, never earlier). */
  sentEventMissing: number;
}

/** Lookups of the lineage that read the tracking store. */
export interface LineageDeps {
  /** The trigger of a run; undefined when the run is unknown. */
  trigger(runId: string): Promise<Run['trigger'] | undefined>;
  /** When an outbound file reached `sent`: the time of its `SENT` event; undefined without one. */
  sentAt(outboundId: string): Promise<string | undefined>;
  /** An artifact the builder no longer holds (older than the horizon, or before the window). */
  artifact(id: string): Promise<TimedArtifact | null>;
}

export interface LineageOptions {
  /** Inbound files created in [from, to) are this run's files. */
  window: { from: string; to: string };
  /** How long an artifact is held for its children; older parents are read through `deps`. */
  horizonMs: number;
  /** Sent files timed at once. Default 16. */
  concurrency?: number;
  /** Each timing, for tests; the builder keeps only the latencies. */
  onTiming?: (timing: FileTiming) => void;
}

/** What the builder holds of each artifact: kept small, so a 24-hour window streams through. */
interface Held {
  roots: readonly string[];
  createdMs: number;
  updatedMs: number;
}

// SPEC-Q-840: receive, sent and schedule wait as the question's reading defines them.
const ms = (iso: string): number => Date.parse(iso);
const isInboundFile = (a: Pick<TimedArtifact, 'kind' | 'direction' | 'parentIds'>) =>
  a.kind === 'file' && a.direction === 'in' && a.parentIds.length === 0;
const MAX_DEPTH = 8;
const MISSING_IDS = 20;

/** Latencies in a typed array: 10 million files a day is 80 MB, sorted in place. */
class Samples {
  #values = new Float64Array(1_024);
  #count = 0;
  push(value: number): void {
    if (this.#count === this.#values.length) {
      const grown = new Float64Array(this.#values.length * 2);
      grown.set(this.#values);
      this.#values = grown;
    }
    this.#values[this.#count] = value;
    this.#count += 1;
  }
  summary(): LatencySummary {
    return ofSorted(this.#values.subarray(0, this.#count).sort());
  }
}

/**
 * Links each sent outbound file to the inbound files it came from, through `parentIds`, and times
 * it (NFR-03, SPEC-Q-840): received is the inbound file's `createdAt` (its bytes are stored, after
 * any poll schedule); sent is the time of the outbound file's `SENT` event, the stage change to
 * `sent`, or its `updatedAt` when it has none. Schedule wait is the time a file made by a scheduled
 * run (`trigger: schedule`, a merge flush) waited for that run: from the last update of its direct
 * parents to its own `createdAt`.
 *
 * Artifacts are added oldest first, a page at a time, and each is held only for `horizonMs`: its
 * children are created after it, so they find it held; a straggler reads it through `deps`. Memory
 * stays bounded by the horizon, not the window, plus one number per timed file.
 */
export class LineageBuilder {
  readonly #deps: LineageDeps;
  readonly #o: LineageOptions;
  readonly #from: number;
  readonly #to: number;
  readonly #held = new Map<string, Held>();
  /** Held ids, oldest first, from `#head` on. */
  #order: string[] = [];
  #head = 0;
  readonly #pending = new Set<string>();
  /** Artifacts read back through `deps`, a few at a time. */
  readonly #read = new Map<string, TimedArtifact | null>();
  readonly #samples = new Samples();
  #inbound = 0;
  #merged = 0;
  #sentEventMissing = 0;

  constructor(deps: LineageDeps, options: LineageOptions) {
    this.#deps = deps;
    this.#o = options;
    this.#from = ms(options.window.from);
    this.#to = ms(options.window.to);
  }

  /** Adds artifacts in `createdAt` order, oldest first, continuing the earlier pages. */
  async add(artifacts: readonly TimedArtifact[]): Promise<void> {
    const sent: { out: TimedArtifact; roots: readonly string[] }[] = [];
    for (const a of artifacts) {
      this.#evictBefore(ms(a.createdAt) - this.#o.horizonMs);
      const roots = await this.#rootsOf(a);
      this.#hold(a, roots);
      if (isInboundFile(a) && this.#inWindow(ms(a.createdAt))) {
        this.#inbound += 1;
        this.#pending.add(a.id);
      }
      if (a.kind === 'file' && a.direction === 'out' && a.stage === 'sent' && a.status === 'ok') {
        for (const id of roots) this.#pending.delete(id);
        if (roots.length > 1) this.#merged += 1;
        else if (roots.length === 1) sent.push({ out: a, roots });
      }
    }
    const limit = this.#o.concurrency ?? 16;
    for (let i = 0; i < sent.length; i += limit) {
      await Promise.all(sent.slice(i, i + limit).map(({ out, roots }) => this.#time(out, roots)));
    }
  }

  finish(): Lineage {
    return {
      latency: this.#samples.summary(),
      inboundFiles: this.#inbound,
      sentFiles: this.#inbound - this.#pending.size,
      missing: this.#pending.size,
      missingIds: [...this.#pending].slice(0, MISSING_IDS),
      merged: this.#merged,
      sentEventMissing: this.#sentEventMissing,
    };
  }

  #inWindow(at: number): boolean {
    return at >= this.#from && at < this.#to;
  }

  #hold(a: TimedArtifact, roots: readonly string[]): void {
    if (!this.#held.has(a.id)) this.#order.push(a.id);
    this.#held.set(a.id, { roots, createdMs: ms(a.createdAt), updatedMs: ms(a.updatedAt) });
  }

  #evictBefore(cutoff: number): void {
    while (this.#head < this.#order.length) {
      const id = this.#order[this.#head] as string;
      const held = this.#held.get(id);
      if (held !== undefined && held.createdMs >= cutoff) break;
      this.#held.delete(id);
      this.#head += 1;
    }
    if (this.#head > 65_536 && this.#head * 2 > this.#order.length) {
      this.#order = this.#order.slice(this.#head);
      this.#head = 0;
    }
  }

  async #rootsOf(a: TimedArtifact, depth = 0): Promise<readonly string[]> {
    if (isInboundFile(a)) return [a.id];
    const roots = new Set<string>();
    for (const parentId of a.parentIds) {
      for (const id of await this.#rootsById(parentId, depth + 1)) roots.add(id);
    }
    return [...roots];
  }

  async #rootsById(id: string, depth: number): Promise<readonly string[]> {
    const held = this.#held.get(id);
    if (held !== undefined) return held.roots;
    if (depth > MAX_DEPTH) return [];
    const found = await this.#readBack(id);
    return found === null ? [] : this.#rootsOf(found, depth);
  }

  async #created(id: string): Promise<number | undefined> {
    const held = this.#held.get(id);
    if (held !== undefined) return held.createdMs;
    const found = await this.#readBack(id);
    return found === null ? undefined : ms(found.createdAt);
  }

  async #updated(id: string): Promise<number | undefined> {
    const held = this.#held.get(id);
    if (held !== undefined) return held.updatedMs;
    const found = await this.#readBack(id);
    return found === null ? undefined : ms(found.updatedAt);
  }

  async #readBack(id: string): Promise<TimedArtifact | null> {
    if (this.#read.has(id)) return this.#read.get(id) ?? null;
    const found = await this.#deps.artifact(id);
    if (this.#read.size >= 1_000) this.#read.clear();
    this.#read.set(id, found);
    return found;
  }

  async #time(out: TimedArtifact, roots: readonly string[]): Promise<void> {
    const rootId = roots[0] as string;
    const receivedMs = await this.#created(rootId);
    // Only this run's files are its samples.
    if (receivedMs === undefined || !this.#inWindow(receivedMs)) return;
    let scheduleWaitMs = 0;
    if ((await this.#deps.trigger(out.runId)) === 'schedule') {
      const parents = await Promise.all(out.parentIds.map((id) => this.#updated(id)));
      const ready = Math.max(...parents.map((t) => t ?? ms(out.createdAt)));
      scheduleWaitMs = Math.max(0, ms(out.createdAt) - ready);
    }
    const event = await this.#deps.sentAt(out.id);
    if (event === undefined) this.#sentEventMissing += 1;
    const sentAt = event ?? out.updatedAt;
    const latencyMs = ms(sentAt) - receivedMs - scheduleWaitMs;
    this.#samples.push(latencyMs);
    this.#o.onTiming?.({
      inboundId: rootId,
      outboundId: out.id,
      receivedAt: new Date(receivedMs).toISOString(),
      sentAt,
      scheduleWaitMs,
      latencyMs,
    });
  }
}

/** The lineage of artifacts held in memory (tests, small windows), with the same rules. */
export async function lineageOf(
  artifacts: readonly TimedArtifact[],
  deps: Partial<LineageDeps> & { runs?: ReadonlyMap<string, Pick<Run, 'trigger'>> },
  options: Omit<LineageOptions, 'horizonMs'> & { horizonMs?: number },
): Promise<Lineage> {
  const byId = new Map(artifacts.map((a) => [a.id, a]));
  const builder = new LineageBuilder(
    {
      trigger: deps.trigger ?? (async (runId) => deps.runs?.get(runId)?.trigger),
      sentAt: deps.sentAt ?? (async () => undefined),
      artifact: deps.artifact ?? (async (id) => byId.get(id) ?? null),
    },
    { horizonMs: Number.MAX_SAFE_INTEGER, ...options },
  );
  const ordered = [...artifacts].sort(
    (a, b) => ms(a.createdAt) - ms(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  await builder.add(ordered);
  return builder.finish();
}

/** Nearest-rank percentiles, in milliseconds, exact on the samples given. */
export function summarize(values: readonly number[]): LatencySummary {
  return ofSorted(Float64Array.from(values).sort());
}

function ofSorted(sorted: Float64Array): LatencySummary {
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
  };
}
