import type { CompleteEnvelopeSettings, HookReference } from '@spur/domain';
import type { CompiledConfig, ScriptContextData, ScriptDocument } from '@spur/ports';
import { findHookBundle, HookError, type HookRunner, hookDetails } from '../hooks/index.ts';
import type { LogSink } from '../logging.ts';
import { overriddenSettings } from './profile.ts';

/** One run of a profile's envelope override hook. */
export interface OverrideCall {
  readonly runner: HookRunner;
  readonly config: Pick<CompiledConfig, 'mappingBundles'>;
  readonly log: LogSink;
  readonly settings: CompleteEnvelopeSettings;
  readonly ref: HookReference;
  /** The document the hook sees: the one enveloped, or a merge batch's first member (Q-748). */
  readonly document: ScriptDocument;
  readonly context: ScriptContextData;
  /** The envelope time, behind `ctx.now()`. */
  readonly at: Date;
  /** The document's id: the hook's artifact and the seed of its `Math.random` (REQ-SCR-009). */
  readonly documentId: string;
}

/**
 * Runs the profile's override hook and writes its values into the settings (CR-030 decision 2,
 * REQ-SCR-012). Callers run it before any number is allocated, so a failing hook uses none up
 * (CR-030 decision 3, REQ-ENV-003). A value the profile has no place for (a UNG id without
 * `groups`) is left out with a warning that names the field, never its value (WP-714).
 */
export async function overrideSettings(call: OverrideCall): Promise<CompleteEnvelopeSettings> {
  const { runner, config, log, settings, ref, document, context, at, documentId } = call;
  const kind = 'envelopeOverride';
  const values = await runner.run({
    ref,
    kind,
    document,
    context,
    clock: { now: () => new Date(at) },
    artifactId: documentId,
    randomSeed: documentId,
  });
  return overriddenSettings(
    settings,
    values,
    (address, message, details = {}) => {
      const bundle = findHookBundle(config, ref, kind);
      return new HookError('MAPPING_ERROR', message, {
        ...hookDetails(bundle, kind),
        address,
        ...details,
      });
    },
    (field) => {
      log.warn('envelope.override_ignored', {
        field,
        reason: 'The envelope profile has no functional groups',
      });
    },
  );
}
