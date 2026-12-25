import {
  checkFilename,
  createCounterAllocator,
  parseCommonOutboundSettings,
  renderFilename,
} from '@spur/channels';
import { type HookReference, isRemoteFilename } from '@spur/domain';
import type { Artifact, CompiledChannel, CompiledConfig, HookFileInfoData } from '@spur/ports';
import { callHook, type HookDeps, HookError, hookPartner } from '../hooks/index.ts';
import type { LogSink } from '../logging.ts';
import type { EngineAdapters } from '../types.ts';

/** What naming an outbound file reads. */
export interface NameDeps {
  readonly config: CompiledConfig;
  readonly adapters: Pick<EngineAdapters, 'scripts' | 'tracking'>;
  readonly log: LogSink;
}

/** Most resends of resends followed to the first file, against a cycle in bad data. */
const MAX_RESEND_DEPTH = 100;

/** SPEC-Q-510: what a filename hook is told when the file has no editype or message type. */
const UNKNOWN_EDITYPE = 'fixed';
const UNKNOWN_MESSAGE_TYPE = 'unknown';

/** The channel's filename hook (CR-030 decision 4), if its settings name one. */
export function filenameHookOf(channel: CompiledChannel): HookReference | undefined {
  return parseCommonOutboundSettings(channel.settings).filenameHook;
}

/** The channel gives its files their names: by a template or a hook (REQ-CH-001). */
export const channelNamesFiles = (channel: CompiledChannel): boolean =>
  channel.filenameTemplate !== undefined || filenameHookOf(channel) !== undefined;

/**
 * The remote name (REQ-CH-001, Q-267). SPEC-Q-389: a hook wins over the template, whose rendered
 * name it gets as `templateName`, and over a passthrough file's original name. Else a template
 * wins. Dates come from the creation time of the file, a resent file's being that of the file it
 * repeats, and counters from the file's own allocations, so a repeated run gets the same name.
 * Without a template or a hook, a passthrough file has the name it arrived with, and any other file
 * is named by its id. A failing hook throws a `HookError`.
 */
export async function nameOf(
  deps: NameDeps,
  channel: CompiledChannel,
  file: Artifact,
): Promise<string> {
  const hook = filenameHookOf(channel);
  if (channel.filenameTemplate === undefined && hook === undefined) {
    return checkFilename(file.filename ?? file.id);
  }
  const at = new Date(await nameTime(deps.adapters.tracking, file));
  const clock = { now: () => new Date(at) };
  const { config, adapters } = deps;
  const { tenantId, id, messageType, controlRef, businessRef } = file;
  const partner = config.partners.find((p) => p.id === file.toPartnerId);
  const templateName =
    channel.filenameTemplate === undefined
      ? undefined
      : await renderFilename(
          channel.filenameTemplate,
          { partner: partner?.code, messageType, controlRef, businessRef, artifactId: id },
          {
            clock,
            timezone: channel.timezone,
            counter: createCounterAllocator(adapters.tracking, tenantId, id),
          },
        );
  if (hook === undefined) return templateName as string;
  return hookName(deps, hook, file, clock, templateName);
}

/** SPEC-Q-389: what the hook sees; no filename hint and no envelope identifiers at deliver. */
async function hookName(
  { config, adapters, log }: NameDeps,
  ref: HookReference,
  file: Artifact,
  clock: { now(): Date },
  templateName: string | undefined,
): Promise<string> {
  const info: HookFileInfoData = {
    editype: file.editype ?? UNKNOWN_EDITYPE,
    messageType: file.messageType ?? UNKNOWN_MESSAGE_TYPE,
    artifactId: file.id,
    ...(file.controlRef === undefined ? {} : { controlRef: file.controlRef }),
    ...(file.businessRef === undefined ? {} : { businessRef: file.businessRef }),
    ...(templateName === undefined ? {} : { templateName }),
  };
  const route = config.routes.find((r) => r.id === file.routeId);
  const deps: HookDeps = { tenantId: file.tenantId, config, adapters, log };
  const name = await callHook(deps, {
    ref,
    kind: 'outboundFilename',
    file: info,
    context: {
      route: { code: route?.code ?? '' },
      partners: {
        from: hookPartner(config, file.fromPartnerId),
        to: hookPartner(config, file.toPartnerId),
      },
      envelope: {
        test: file.test,
        ...(file.controlRef === undefined ? {} : { controlRef: file.controlRef }),
      },
    },
    clock,
    artifactId: file.id,
    // The id is a UUIDv5, so a re-run draws the same numbers (REQ-SCR-009).
    randomSeed: file.id,
  });
  if (!isRemoteFilename(name)) {
    // The runtime checks the name already; this guards a runtime that did not.
    throw new HookError('MAPPING_ERROR', 'The outboundFilename hook returned an invalid name', {
      hookKind: 'outboundFilename',
      mapping: ref.mapping,
    });
  }
  return name;
}

/**
 * When the file was created. A resend is a new file artifact, a child of the file it repeats
 * (section 8 "Resend"); it is named with the time of the first file (WP-319).
 */
async function nameTime(
  tracking: Pick<EngineAdapters['tracking'], 'getArtifact'>,
  file: Artifact,
): Promise<string> {
  let current = file;
  for (let depth = 0; depth < MAX_RESEND_DEPTH; depth++) {
    const [parentId] = current.parentIds;
    if (parentId === undefined) break;
    const parent = await tracking.getArtifact(current.tenantId, parentId);
    if (parent === null || parent.kind !== 'file' || parent.direction !== 'out') break;
    current = parent;
  }
  return current.createdAt;
}
