import type { ScriptHost } from '@spur/ports';
import type { ReadReport } from './messages.ts';

// Read tracking is an internal, test-bench-only option of a run (WP-205 part 2): the bench marks
// the host it passes to `ScriptSession.run`, the session asks the SDK runtime to record the input
// fields the mapping reads, and hands the checked list to the recorder. The ScriptHost and
// ScriptResult ports do not change, and a run with an unmarked host does no tracking.

/** Receives one run's reads; called once per run that returned a result. */
export type ReadRecorder = (report: ReadReport) => void;

const recorders = new WeakMap<ScriptHost, ReadRecorder>();

/** Marks `host` so runs with it record their reads into `recorder`; returns the host. */
export function trackReads(host: ScriptHost, recorder: ReadRecorder): ScriptHost {
  recorders.set(host, recorder);
  return host;
}

/** The recorder a host was marked with, if any. */
export function readRecorder(host: ScriptHost): ReadRecorder | undefined {
  return recorders.get(host);
}
