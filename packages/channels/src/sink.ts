import type { CompiledChannel } from '@spur/ports';
import type { IncomingFile } from './types.ts';

// Q-051 (answered): packages/channels owns this interface and the engine implements it
// (WP-302), including the duplicate policy (REQ-CH-003) and the archive copy (REQ-CH-012).
// Channel code never writes blobs or artifacts itself.

export interface ReceiveOptions {
  runId: string;
  /**
   * Artifact id chosen by the caller, for example the UUIDv5 of an `http-in` Idempotency-Key
   * (Q-052). The sink uses it for the file artifact; when an artifact with this id already
   * exists the sink rejects with CONFLICT. Absent: the sink picks a new id. SPEC-Q-106
   */
  artifactId?: string;
  signal?: AbortSignal;
}

export interface ReceiveResult {
  artifactId: string;
  /** True when the duplicate check matched an earlier file (REQ-CH-003). */
  duplicate: boolean;
}

/** Receive stage entry point for channels (section 8 stage 1). */
export interface ReceiveSink {
  /**
   * Stores the bytes under `in/`, creates the file artifact and records inbound-seen.
   * Resolves only after the bytes and the artifact are committed; the poll loop touches the
   * remote file only after it resolves (REQ-CH-002).
   */
  receive(
    tenantId: string,
    channel: CompiledChannel,
    file: IncomingFile,
    opts: ReceiveOptions,
  ): Promise<ReceiveResult>;
}
