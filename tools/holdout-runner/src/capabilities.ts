import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readBundleArchive } from '@spur/domain';
import {
  hasTokenValue,
  mergeTwinTokens,
  secretFieldOf,
  settingsTokens,
  type TwinTokens,
  tokensIn,
} from './bindings.ts';
import { UsageError } from './errors.ts';
import { availableOnAws } from './faults.ts';
import { FEATURES, type Feature, unsupported } from './features.ts';
import type { Expect2 } from './format2.ts';
import type { TwinChannel } from './local/twins/driver.ts';
import { insideFolder, type Scenario } from './manifest.ts';
import type { TargetProfile } from './target.ts';

// The capability table (WP-608f deliverable 7, CR-065 section 4 "Every target refuses before
// setup"): the reasons a target cannot run a scenario, found without opening anything. `run`
// fails a scenario with them before its tenant is made, and `spur-holdout check` prints them, so
// the two never disagree (Q-885). The step code and the session keep their own guards.

/**
 * Steps the `aws` target does not offer (CR-037 decision point 5); of `fault` steps it runs
 * status faults on `http-out` channels (CR-065 section 2, WP-608g).
 */
const AWS_LOCAL_STEPS = new Set(['clock', 'housekeeping']);
/** Expectations a target may be unable to read (`TargetProfile.unreadable`, WP-608g). */
const READS = ['runs', 'channels', 'archives'] as const;

/** The scenario root of a scenario folder (`<root>/sets/<set>/<name>`). */
export const rootOf = (scenario: Scenario): string => dirname(dirname(dirname(scenario.folder)));

/** The `expect` of a manifest and of its wait steps, for format 2; none for format 1. */
function observationsOf(scenario: Scenario): Partial<Expect2>[] {
  const m = scenario.manifest;
  if (m.format !== 2) return [];
  return [m.expect, ...(m.steps ?? []).flatMap((s) => (s.do === 'wait' ? [s.until] : []))];
}

/** The bundle's channels by code, or none when the bundle cannot be read (setup refuses it). */
async function bundleChannels(scenario: Scenario): Promise<Map<string, TwinChannel>> {
  let bytes: Buffer;
  try {
    bytes = await readFile(insideFolder(scenario.folder, scenario.manifest.bundle, scenario.name));
  } catch {
    return new Map();
  }
  const read = readBundleArchive(bytes);
  if (!read.ok) return new Map();
  return new Map(
    read.content.channels.map((c) => [
      c.code,
      {
        id: c.code,
        code: c.code,
        direction: String(c.direction).toLowerCase() === 'in' ? 'in' : 'out',
        type: String(c.type),
        settings: (c.settings ?? {}) as Record<string, unknown>,
      },
    ]),
  );
}

/** The bundle's own token values of a channel, through its driver (Q-520). */
function bundleTokens(profile: TargetProfile, channel: TwinChannel): TwinTokens {
  const driver = profile.twins[channel.type]?.({ scenario: 'check' });
  try {
    return driver?.tokens?.(channel) ?? settingsTokens(channel.settings);
  } catch {
    return {};
  } finally {
    void driver?.close().catch(() => {});
  }
}

/**
 * CR-093 section 5: an `mcp` step with `transport: "http"` on a target whose deployment does not
 * turn the hosted MCP server on fails at load, exit 2 (WP-837b AC4, SPEC-Q-1105).
 */
export function refuseHostedMcp(
  scenarios: readonly Scenario[],
  target: { kind: 'local' | 'aws'; profile?: TargetProfile | undefined },
): void {
  if (target.profile?.mcpHosted === true) return;
  for (const scenario of scenarios) {
    const m = scenario.manifest;
    if (m.format !== 2) continue;
    for (const [i, step] of (m.steps ?? []).entries()) {
      if (step.do === 'mcp' && step.transport === 'http') {
        throw new UsageError(
          `Scenario ${scenario.name}: step ${i + 1} (mcp): transport http needs the hosted MCP ` +
            `server, which target ${target.kind} does not turn on`,
        );
      }
    }
  }
}

/**
 * The reasons `profile`'s target cannot run `scenario`, empty when it can. `kind` alone (no
 * profile) checks features and the steps and expectations the target offers.
 */
export async function cannotRun(
  scenario: Scenario,
  /** The channels the manifest names (`channelsOf` in runner.ts). */
  named: readonly string[],
  target: { kind: 'local' | 'aws'; profile?: TargetProfile | undefined },
  features: Readonly<Record<Feature, boolean>> = FEATURES,
): Promise<string[]> {
  const m = scenario.manifest;
  const reasons = unsupported(m, features).map((f) => `${f} is not supported by this runner yet`);
  if (m.format === 2 && target.kind === 'aws') {
    const types = target.profile === undefined ? undefined : await bundleChannels(scenario);
    for (const [i, step] of (m.steps ?? []).entries()) {
      const type =
        step.do === 'fault' && step.fault === 'channel'
          ? (types?.get(step.channel ?? '')?.type ?? (types === undefined ? undefined : ''))
          : undefined;
      if (AWS_LOCAL_STEPS.has(step.do) || (step.do === 'fault' && !availableOnAws(step, type))) {
        reasons.push(`step ${i + 1} (${step.do}): not available on target aws`);
      }
    }
    for (const key of READS) {
      if (
        target.profile?.unreadable?.includes(key) === true &&
        observationsOf(scenario).some((e) => e[key] !== undefined)
      ) {
        reasons.push(`expect.${key}: not available on target aws`);
      }
    }
    // CR-037 decision point 6: tenant settings on staging wait for a G6 change.
    if (m.tenant !== undefined) reasons.push('tenant settings: not available on target aws');
  }
  const profile = target.profile;
  if (profile === undefined) return reasons;
  // CR-093 section 2: subscriptions point at the target's webhook twin.
  if (m.format === 2 && m.webhooks !== undefined && profile.webhooks !== true)
    reasons.push(`webhooks: the ${profile.kind} target has no webhook twin`);
  const bundle = await bundleChannels(scenario);
  const root = rootOf(scenario);
  // WP-608h, Q-907 point 2: a twin that makes one agreement per scenario serves one
  // inbound channel of its type; the second is refused before any tenant is made.
  const agreed = new Map<string, number>();
  for (const code of named) {
    const channel = bundle.get(code);
    if (channel === undefined || channel.direction !== 'in') continue;
    if (profile.values[channel.type]?.agreements !== true) continue;
    const seen = (agreed.get(channel.type) ?? 0) + 1;
    agreed.set(channel.type, seen);
    if (seen > 1) {
      reasons.push(
        `channel ${code}: one inbound ${channel.type} channel per scenario on target ${profile.kind}`,
      );
    }
  }
  for (const code of named) {
    const channel = bundle.get(code);
    if (channel === undefined) continue;
    if (profile.twins[channel.type] === undefined) {
      reasons.push(
        `channel ${code}: the ${profile.kind} target has no twin for type ${channel.type} yet`,
      );
      continue;
    }
    const used = new Set([
      ...(m.format === 2 ? tokensIn(m.channels?.[code] ?? {}) : []),
      ...tokensIn(m.secrets?.[code] ?? {}),
    ]);
    const values = profile.values[channel.type];
    const twin = mergeTwinTokens(bundleTokens(profile, channel), values);
    for (const token of [...used].sort()) {
      if (!hasTokenValue(token, twin, values)) {
        reasons.push(`channel ${code}: ${token} has no value on target ${profile.kind}`);
      } else {
        // Existence only (Q-885): the key id rules of CR-065 Amendment 1 are for `run`.
        const secret = secretFieldOf(token);
        const problem = secret === undefined ? undefined : values?.[secret]?.problem(root);
        if (problem !== undefined) reasons.push(`channel ${code}: ${problem}`);
      }
    }
  }
  return reasons;
}
