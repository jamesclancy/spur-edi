import type {
  ChannelRegistry,
  IncomingFile,
  ReceiveOptions,
  ReceiveResult,
  ReceiveSink,
} from '@spur/channels';
import { newId, type RunTrigger, SpurError } from '@spur/domain';
import type { CompiledChannel, CompiledConfig, CompiledRoute, Run } from '@spur/ports';
import { z } from 'zod';
import { sendJobs } from '../jobs.ts';
import { errorFields } from '../logging.ts';
import { inboundLegOf } from '../parse/config.ts';
import { type ReceiveDeps, receivedArtifactId } from '../receive/sink.ts';
import { newTraceparent } from '../trace.ts';
import {
  actorInput,
  createRun,
  currentRun,
  idInput,
  parseArgument,
  type RunContext,
} from './deps.ts';

const eventInput = z.object({ channelId: idInput, runId: idInput.optional() });

export interface EventRunInput {
  channelId: string;
  /** A starter that may be repeated passes the same id again. Default: a new one. */
  runId?: string | undefined;
}

/** Starts the run of one pushed or watched file (section 8 "Event"). The sink receives it next. */
export async function startEventRun(
  context: RunContext,
  tenantId: string,
  input: EventRunInput,
): Promise<Run> {
  const tenant = parseArgument(idInput, tenantId, 'tenant id');
  const { channelId, runId } = parseArgument(eventInput, input, 'event run');
  return startReceiveRun(context, tenant, 'event', channelId, runId);
}

async function startReceiveRun(
  context: RunContext,
  tenantId: string,
  trigger: RunTrigger,
  channelId: string,
  runId: string | undefined,
): Promise<Run> {
  const config = await context.snapshots.load(tenantId);
  return createRun(context, tenantId, {
    id: runId ?? newId(context.deps.adapters.clock),
    trigger,
    routeId: inboundLegOf(config, channelId)?.route.id,
  });
}

/**
 * Whether the source may receive the same file again under the same run id. If so, a receive that
 * fails leaves its run `running` for the repeat, because a completed run takes no more work
 * (CR-031). If not, nothing else would end the run, so the failure does.
 */
export type RunIdUse = 'repeated' | 'once';

/**
 * The sink of every event source: each file gets an event run of its own (Q-106), with the run id
 * the source chose.
 */
export function eventSink(context: RunContext, use: RunIdUse): ReceiveSink {
  const { tracking } = context.deps.adapters;
  return {
    async receive(tenantId, channel, file, opts) {
      const { runId } = opts;
      const run = await startEventRun(context, tenantId, { channelId: channel.id, runId });
      if (run.status !== 'running') {
        // A repeat of a file that is done is harmless. Any other file would never be completed.
        const id = receivedArtifactId(channel, file, opts);
        if ((await tracking.getArtifact(tenantId, id)) === null) {
          throw new SpurError('CONFLICT', 'The run has completed and takes no other file', {
            details: { runId },
          });
        }
      }
      return receiveInRun(context, tenantId, channel, file, opts, use);
    },
  };
}

const submitInput = z.object({
  channelId: idInput,
  file: z.custom<IncomingFile>(
    (f) => z.object({ remoteId: z.string().min(1), name: z.string().min(1) }).safeParse(f).success,
  ),
});

export interface SubmitInput {
  channelId: string;
  /** The uploaded file. `remoteId` names it uniquely, for example its upload key. */
  file: IncomingFile;
}

/** Receives one uploaded file on an inbound channel (section 8 "Manual"). */
export async function submitInbound(
  context: RunContext,
  tenantId: string,
  input: SubmitInput,
  actor: string,
): Promise<Run> {
  const tenant = parseArgument(idInput, tenantId, 'tenant id');
  const { channelId, file } = parseArgument(submitInput, input, 'submitted file');
  parseArgument(actorInput, actor, 'actor');
  const { channels } = await context.snapshots.load(tenant);
  const channel = channels.find((c) => c.id === channelId && c.direction === 'in');
  if (channel === undefined) {
    throw new SpurError('NOT_FOUND', 'No active inbound channel has this id', {
      details: { channelId },
    });
  }
  const run = await startReceiveRun(context, tenant, 'manual', channelId, undefined);
  const { artifactId } = await receiveInRun(
    context,
    tenant,
    channel,
    file,
    { runId: run.id },
    'once',
  );
  context.deps.log.info('run.submitted', { tenantId: tenant, runId: run.id, artifactId, actor });
  return currentRun(context, run);
}

/**
 * Polls a route's inbound channels now (section 8 "Manual": "Same as scheduled", Q-297 point 3).
 * Creates an open `manual` run for the route and sends one `ingest` job that names it; the ingest
 * handler polls the route's pollable channels into the run and then seals it (CR-031). The run is
 * returned while the poll is still queued (REQ-API-009).
 */
export async function runRoute(
  context: RunContext,
  tenantId: string,
  routeId: string,
  actor: string,
): Promise<Run> {
  const tenant = parseArgument(idInput, tenantId, 'tenant id');
  const id = parseArgument(idInput, routeId, 'route id');
  parseArgument(actorInput, actor, 'actor');
  const config = await context.snapshots.load(tenant);
  const route = config.routes.find((r) => r.id === id);
  if (route === undefined) {
    throw new SpurError('NOT_FOUND', 'No active route has this id', { details: { routeId: id } });
  }
  const [first] = pollableChannels(config, route, context.deps.channels);
  if (first === undefined) {
    // SPEC-Q-300: a route that only push channels feed cannot be polled, and no run is written.
    throw new SpurError('CONFIG_INVALID', 'The route has no inbound channel that can be polled', {
      details: { routeId: id, mode: 'poll' },
    });
  }
  const { adapters, log } = context.deps;
  const run = await createRun(context, tenant, {
    id: newId(adapters.clock),
    trigger: 'manual',
    routeId: id,
    open: true,
  });
  const fields = { tenantId: tenant, runId: run.id, routeId: id, actor };
  try {
    // Q-256: the job names the first channel; the handler finds the others from the run's route.
    await sendJobs(adapters.queue, 'ingest', [
      {
        tenantId: tenant,
        artifactId: first.id,
        stage: 'received',
        attempt: 0,
        runId: run.id,
        traceparent: newTraceparent(),
      },
    ]);
  } catch (error) {
    // Nothing would poll or seal the run, so it ends here, empty and in `error`.
    try {
      await adapters.tracking.sealRun(tenant, run.id);
    } catch (cause) {
      log.warn('run.seal_failed', { ...fields, ...errorFields(cause) });
    }
    await endEmptyRun(context.deps, tenant, run.id);
    log.error('run.route_failed', { ...fields, ...errorFields(error) });
    throw error;
  }
  log.info('run.route_started', fields);
  return run;
}

/**
 * Inbound channel types that never poll, for a caller that passes no channel registry (the API and
 * `spur run` today). SPEC-Q-302.
 */
const PUSH_ONLY_TYPES: ReadonlySet<string> = new Set(['http-in', 'as2']);

/**
 * The channels a manual poll of the route polls: its inbound legs in `seq` order, each active
 * inbound channel of the snapshot once, if its type can poll. With a registry, a type polls when its
 * adapter has `poll`; without one, unless it is a known push-only type (SPEC-Q-302).
 */
export function pollableChannels(
  config: CompiledConfig,
  route: CompiledRoute,
  registry: ChannelRegistry | undefined,
): CompiledChannel[] {
  const canPoll = (type: string): boolean =>
    registry === undefined
      ? !PUSH_ONLY_TYPES.has(type)
      : registry.inbound(type)?.poll !== undefined;
  const found: CompiledChannel[] = [];
  for (const leg of [...route.inbound].sort((a, b) => a.seq - b.seq)) {
    const channel = config.channels.find((c) => c.id === leg.channelId && c.direction === 'in');
    if (channel === undefined || found.includes(channel) || !canPoll(channel.type)) continue;
    found.push(channel);
  }
  return found;
}

async function receiveInRun(
  context: RunContext,
  tenantId: string,
  channel: CompiledChannel,
  file: IncomingFile,
  opts: ReceiveOptions,
  use: RunIdUse,
): Promise<ReceiveResult> {
  try {
    return await context.sink.receive(tenantId, channel, file, opts);
  } catch (error) {
    if (use === 'once') await endEmptyRun(context.deps, tenantId, opts.runId);
    throw error;
  }
}

/**
 * A receive or poll that failed before it created an artifact leaves nothing that would end the run,
 * so it ends here, in `error`. A run that is open or owns artifacts is left alone.
 */
export async function endEmptyRun(
  deps: Pick<ReceiveDeps, 'adapters' | 'log'>,
  tenantId: string,
  runId: string,
): Promise<void> {
  const { tracking, clock } = deps.adapters;
  try {
    const { pending, ok, error } = await tracking.getRunCounts(tenantId, runId, { snapshot: true });
    const run = await tracking.getRun(tenantId, runId);
    if (pending !== 0 || ok !== 0 || error !== 0 || run?.status !== 'running' || run.open) return;
    await tracking.completeRun(tenantId, runId, {
      status: 'error',
      endedAt: clock.now().toISOString(),
    });
  } catch (cause) {
    // The caller gets the error of the receive.
    deps.log.warn('run.end_failed', { tenantId, runId, ...errorFields(cause) });
  }
}
