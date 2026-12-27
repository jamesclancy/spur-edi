// Fault steps at load (CR-037 section 11, WP-314n): which channel each fault may name, given the
// bundle's channel types. Messages name rules, steps, channel codes and types, never a value.

import { tokensIn } from './bindings.ts';
import type { Manifest2, Step } from './format2.ts';

export type FaultStep = Extract<Step, { do: 'fault' }>;
export type ChannelFault = FaultStep & { fault: 'channel'; channel: string; mode: string };

/** The modes the runner's TCP proxy serves (CR-037 section 11). */
export const PROXY_MODES = ['down', 'slow', 'cut'] as const;

/**
 * The channel types whose faults go through the runner's TCP fault proxy: those whose twin the
 * runner reaches at a host and port the scenario binds with `{twin.host}` and `{twin.port}`.
 */
export const PROXY_TYPES: readonly string[] = ['sftp', 's3'];

// SPEC-Q-591: CR-037 section 11 also names ftp, ftps, smtp, imap and pop3. Until they are proxied
// a fault on one is refused at load with the reason, rather than run half-working.
const NOT_PROXIED: Readonly<Record<string, string>> = {
  ftp: 'ftp and ftps channels have no proxy faults: their passive data connections are not proxied',
  ftps: 'ftp and ftps channels have no proxy faults: their passive data connections are not proxied',
  smtp: 'smtp channels have no proxy faults yet: the twin has no {twin.host} binding',
  imap: 'imap channels have no proxy faults yet: the twin has no {twin.host} binding',
  pop3: 'pop3 channels have no proxy faults yet: the twin has no {twin.host} binding',
  localdir: 'localdir channels have no faults',
};

/** A channel of the bundle as the fault rules need it. */
export interface BundleChannel {
  type: string;
  direction: string;
}

/**
 * Whether `--target aws` runs a fault step (CR-065 section 2, WP-608g): `status` or `clear` on a
 * channel fault, whose channel must be `http-out` (checked when its `type` is known). Every other
 * fault stays local (CR-037 decision point 5).
 */
export function availableOnAws(step: FaultStep, type?: string): boolean {
  return (
    step.fault === 'channel' &&
    (step.mode === 'status' || step.mode === 'clear') &&
    (type === undefined || type === 'http-out')
  );
}

const isChannelFault = (step: Step): step is ChannelFault =>
  step.do === 'fault' && step.fault === 'channel';

/** The format 2 fault steps of a manifest, with their index in `steps`. */
export function faultSteps(m: Manifest2): { step: FaultStep; index: number }[] {
  return (m.steps ?? []).flatMap((step, index) => (step.do === 'fault' ? [{ step, index }] : []));
}

/** The codes of the channels that channel faults name, each once. */
export function faultChannels(m: Manifest2): string[] {
  return [...new Set((m.steps ?? []).filter(isChannelFault).map((s) => s.channel))];
}

/** True when the channel's binding routes `host` and `port` through `{twin.host}`, `{twin.port}`. */
export function boundThroughProxy(m: Manifest2, code: string): boolean {
  const tokens = tokensIn(m.channels?.[code]?.settings ?? {});
  return tokens.has('{twin.host}') && tokens.has('{twin.port}');
}

/**
 * The rule each channel fault of the manifest breaks, as `steps.<i>.<field>: <rule>` (exit 2,
 * WP-314n deliverable 4): `status` needs an `http-out` channel, `mdn` an outbound `as2` channel,
 * and `down`, `slow`, `cut` and `clear` on a proxied type a channel bound through the proxy.
 */
export function faultProblems(
  m: Manifest2,
  channels: ReadonlyMap<string, BundleChannel>,
): string[] {
  const problems: string[] = [];
  for (const { step, index } of faultSteps(m)) {
    if (!isChannelFault(step)) continue;
    const at = `steps.${index}`;
    const channel = channels.get(step.channel);
    if (channel === undefined) {
      problems.push(`${at}.channel: names no channel of the bundle`);
      continue;
    }
    const { type } = channel;
    const proxied = PROXY_TYPES.includes(type);
    if (step.mode === 'status') {
      if (type !== 'http-out') problems.push(`${at}.mode: status needs an http-out channel`);
      // SPEC-Q-405: the HTTP twin answers a final status only (WP-408c).
      else if ((step.status ?? 200) < 200)
        problems.push(`${at}.status: the HTTP twin answers 200 to 599`);
    } else if (step.mode === 'mdn') {
      if (type !== 'as2' || channel.direction.toLowerCase() !== 'out')
        problems.push(`${at}.mode: mdn needs an outbound as2 channel`);
    } else if (NOT_PROXIED[type] !== undefined) {
      problems.push(`${at}.channel: ${NOT_PROXIED[type]}`);
    } else if (proxied) {
      if (!boundThroughProxy(m, step.channel))
        problems.push(
          `${at}.channel: a channel fault needs host and port bound to {twin.host} and {twin.port}`,
        );
    } else if (step.mode !== 'clear' || (type !== 'http-out' && type !== 'as2')) {
      problems.push(`${at}.mode: ${step.mode} is not available for type ${type}`);
    }
  }
  return problems;
}
