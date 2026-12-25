import { z } from 'zod';
import { type FaultStep, PROXY_TYPES } from '../faults.ts';
import { SetupError } from '../target.ts';
import type { FaultProxy, ProxyMode } from './fault-proxy.ts';
import type { ScenarioStack } from './stack.ts';
import type { StatusFault, TwinChannel } from './twins/index.ts';

// The fault steps of one local session (CR-037 section 11, WP-314n). Each fault reaches only the
// scenario's own stack and twins: its worker child process, its fault proxies, the HTTP twin's
// behaviour on its channel's own path, and the AS2 stub of its own worker. `end` undoes them all
// when the session closes, whether the scenario passed or not.

export interface FaultControlDeps {
  stack: Pick<ScenarioStack, 'setWorker' | 'setAs2Mdn'>;
  channels: ReadonlyMap<string, TwinChannel>;
  /** The fault proxies of the session, by channel code. */
  proxies: ReadonlyMap<string, FaultProxy>;
  /** The `status` faults of a channel's twin, for `http-out` channels with a twin. */
  statusFaultOf(code: string): StatusFault | undefined;
}

const connectorSchema = z.looseObject({ connectorId: z.string().min(1) });

export interface FaultControl {
  apply(step: FaultStep): Promise<void>;
  /** Ends every fault: proxies back to normal, status faults and MDN modes cleared. Never throws. */
  end(): Promise<void>;
}

export function faultControl(deps: FaultControlDeps): FaultControl {
  /** Channels with a `status` fault set, cleared by `end`. */
  const statusSet = new Set<string>();

  const channelOf = (code: string): TwinChannel => {
    const channel = deps.channels.get(code);
    if (channel === undefined) throw new SetupError(`the bundle has no channel ${code}`);
    return channel;
  };
  const connectorOf = (channel: TwinChannel): string => {
    const parsed = connectorSchema.safeParse(channel.settings);
    if (!parsed.success)
      throw new SetupError(`channel ${channel.code}: the as2 settings are invalid`);
    return parsed.data.connectorId;
  };
  const statusOf = (channel: TwinChannel): StatusFault => {
    const fault = channel.type === 'http-out' ? deps.statusFaultOf(channel.code) : undefined;
    if (fault === undefined)
      throw new SetupError(`channel ${channel.code}: status needs an http-out channel`);
    return fault;
  };
  const setMdn = async (
    channel: TwinChannel,
    mode: Parameters<NonNullable<ScenarioStack['setAs2Mdn']>>[1],
  ) => {
    if (deps.stack.setAs2Mdn === undefined)
      throw new SetupError('mdn faults are not available on this stack');
    await deps.stack.setAs2Mdn(connectorOf(channel), mode).catch(() => {
      throw new SetupError(`channel ${channel.code}: setting the MDN of the worker failed`);
    });
  };

  return {
    async apply(step) {
      if (step.fault === 'worker') {
        const state = step.state ?? 'running';
        if (deps.stack.setWorker === undefined)
          throw new SetupError('worker faults are not available on this stack');
        await deps.stack.setWorker(state).catch(() => {
          throw new SetupError(
            state === 'stopped' ? 'stopping the worker failed' : 'starting the worker again failed',
          );
        });
        return;
      }
      const channel = channelOf(step.channel ?? '');
      const proxy = deps.proxies.get(channel.code);
      const mode = step.mode ?? 'clear';
      if (mode === 'down' || mode === 'slow' || mode === 'cut') {
        if (proxy === undefined)
          throw new SetupError(`channel ${channel.code} is not bound through the fault proxy`);
        const next: ProxyMode =
          mode === 'down'
            ? { mode }
            : mode === 'slow'
              ? { mode, latencyMs: step.latencyMs ?? 0, bytesPerSecond: step.bytesPerSecond }
              : { mode, afterBytes: step.afterBytes ?? 0 };
        proxy.set(next);
      } else if (mode === 'status') {
        const fault = statusOf(channel);
        // Held before the call: a fault the twin took though the answer was lost still ends.
        statusSet.add(channel.code);
        await fault.set(channel, step.status ?? 503, step.times);
      } else if (mode === 'mdn') {
        if (channel.type !== 'as2')
          throw new SetupError(`channel ${channel.code}: mdn needs an as2 channel`);
        await setMdn(channel, step.mdn);
      } else {
        proxy?.set({ mode: 'clear' });
        if (channel.type === 'http-out') {
          await statusOf(channel).clear(channel);
          statusSet.delete(channel.code);
        } else if (channel.type === 'as2') {
          await setMdn(channel, undefined);
        } else if (proxy === undefined && PROXY_TYPES.includes(channel.type)) {
          throw new SetupError(`channel ${channel.code} is not bound through the fault proxy`);
        }
      }
    },
    async end() {
      for (const proxy of deps.proxies.values()) proxy.set({ mode: 'clear' });
      for (const code of statusSet) {
        const channel = deps.channels.get(code);
        if (channel !== undefined)
          await deps
            .statusFaultOf(code)
            ?.clear(channel)
            .catch(() => {});
      }
      statusSet.clear();
      // MDN modes live in the worker child process, which the session stops next.
    },
  };
}
