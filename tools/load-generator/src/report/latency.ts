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

export interface Lineage {
  timings: FileTiming[];
  /** Inbound files in the window: `file`, `in`, no parent (chunk files have one, Q-259). */
  inboundFiles: number;
  /** Inbound files with at least one outbound file sent from them. */
  sentFiles: number;
  /** Inbound files with no outbound file sent: lost or not yet delivered (NFR-02). */
  missing: string[];
  /** Sent outbound files made from more than one inbound file: not NFR-03 samples. */
  merged: number;
}

// SPEC-Q-840: receive, sent and schedule wait as the question's reading defines them.
const ms = (iso: string): number => Date.parse(iso);
const isInboundFile = (a: TimedArtifact) =>
  a.kind === 'file' && a.direction === 'in' && a.parentIds.length === 0;

/**
 * Links each sent outbound file to the inbound files it came from, through `parentIds`, and times
 * it (NFR-03, SPEC-Q-840): received is the inbound file's `createdAt` (its bytes are stored, after
 * any poll schedule), sent is the outbound file's `updatedAt` at stage `sent`, status `ok`. Schedule
 * wait is the time a file made by a scheduled run (`trigger: schedule`, a merge flush) waited for
 * that run: from the last update of its direct parents to its own `createdAt`.
 */
export function lineage(
  artifacts: readonly TimedArtifact[],
  runs: ReadonlyMap<string, Pick<Run, 'trigger'>>,
): Lineage {
  const byId = new Map(artifacts.map((a) => [a.id, a]));
  const roots = (start: TimedArtifact): Set<string> => {
    const found = new Set<string>();
    const seen = new Set<string>();
    const queue = [...start.parentIds];
    while (queue.length > 0) {
      const id = queue.pop() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      const a = byId.get(id);
      if (a === undefined) continue;
      if (isInboundFile(a)) found.add(id);
      else queue.push(...a.parentIds);
    }
    return found;
  };
  const inbound = artifacts.filter(isInboundFile);
  const delivered = new Set<string>();
  const timings: FileTiming[] = [];
  let merged = 0;
  for (const out of artifacts) {
    if (out.kind !== 'file' || out.direction !== 'out') continue;
    if (out.stage !== 'sent' || out.status !== 'ok') continue;
    const from = [...roots(out)];
    for (const id of from) delivered.add(id);
    if (from.length !== 1) {
      if (from.length > 1) merged += 1;
      continue;
    }
    const root = byId.get(from[0] as string) as TimedArtifact;
    let scheduleWaitMs = 0;
    if (runs.get(out.runId)?.trigger === 'schedule') {
      const ready = Math.max(
        ...out.parentIds.map((id) => ms(byId.get(id)?.updatedAt ?? out.createdAt)),
      );
      scheduleWaitMs = Math.max(0, ms(out.createdAt) - ready);
    }
    timings.push({
      inboundId: root.id,
      outboundId: out.id,
      receivedAt: root.createdAt,
      sentAt: out.updatedAt,
      scheduleWaitMs,
      latencyMs: ms(out.updatedAt) - ms(root.createdAt) - scheduleWaitMs,
    });
  }
  return {
    timings,
    inboundFiles: inbound.length,
    sentFiles: inbound.filter((a) => delivered.has(a.id)).length,
    missing: inbound.filter((a) => !delivered.has(a.id)).map((a) => a.id),
    merged,
  };
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/** Nearest-rank percentiles, in milliseconds, exact on the samples given. */
export function summarize(values: readonly number[]): LatencySummary {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
  };
}
