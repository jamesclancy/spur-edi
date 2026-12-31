// The feature gate (WP-314f): which format 2 features this build of the runner implements. Every
// format 2 field is parsed and validated; a scenario that uses a feature marked false here fails
// at setup with `<feature> is not supported by this runner yet`, so it never passes (CR-037
// principles). The package that implements a feature flips its entry.

import type { Expect2, Manifest2 } from './format2.ts';
import type { Manifest } from './manifest.ts';

export const FEATURES = {
  'step drop': true,
  'step wait': true,
  'step capture': true,
  settleSeconds: true,
  /** WP-314g */
  'tenant.settings': true,
  'channels settings': true,
  'channels prepare': true,
  /** WP-314h */
  'expect.events': true,
  'expect.archives': true,
  'expect.remote': true,
  'expect.runs': true,
  'expect.channels': true,
  'ackState none': true,
  /** WP-314i */
  'drop http': true,
  'capture from drop': true,
  'outbound http': true,
  /** WP-314j */
  'outbound order unordered': true,
  'outbound grammar': true,
  'optional ignore entries': true,
  /** WP-314k */
  exclusive: true,
  /** WP-314l */
  'step action': true,
  /** WP-314m */
  'step console': true,
  /** WP-314n */
  'step fault': true,
  /** WP-314o */
  'step clock': true,
  'step housekeeping': true,
  /** WP-837 (CR-093 sections 2 to 4) */
  webhooks: true,
  'expect.webhooks': true,
  'step sync': true,
  /** WP-837b (CR-093 section 5) */
  'step mcp': false,
  tenantSettings: false,
} satisfies Record<string, boolean>;
export type Feature = keyof typeof FEATURES;

type ExpectLike = Partial<Expect2>;

function expectFeatures(e: ExpectLike, out: Set<Feature>): void {
  for (const key of ['events', 'archives', 'remote', 'runs', 'channels'] as const) {
    if (e[key] !== undefined) out.add(`expect.${key}`);
  }
  if ((e.acks ?? []).some((a) => a.ackState === 'none')) out.add('ackState none');
  for (const o of e.outbound ?? []) {
    if (o.order === 'unordered') out.add('outbound order unordered');
    if (o.grammar !== undefined) out.add('outbound grammar');
    if (o.http !== undefined) out.add('outbound http');
    if ((o.ignore ?? []).some((i) => i.endsWith('?'))) out.add('optional ignore entries');
  }
}

/** The format 2 features a manifest uses, in the table's order. Format 1 uses none. */
export function featuresOf(manifest: Manifest): Feature[] {
  if (manifest.format === 1) return [];
  const m: Manifest2 = manifest;
  const used = new Set<Feature>();
  for (const step of m.steps ?? []) {
    used.add(`step ${step.do}`);
    if (step.do === 'drop' && step.http !== undefined) used.add('drop http');
    if (step.do === 'capture' && 'drop' in step.from) used.add('capture from drop');
    if (step.do === 'wait') expectFeatures(step.until, used);
  }
  expectFeatures(m.expect, used);
  if ((m.settleSeconds ?? 0) > 0) used.add('settleSeconds');
  if (m.exclusive === true) used.add('exclusive');
  if (m.webhooks !== undefined) used.add('webhooks');
  if (m.expect.webhooks !== undefined) used.add('expect.webhooks');
  if (m.tenantSettings !== undefined) used.add('tenantSettings');
  if (m.tenant !== undefined) used.add('tenant.settings');
  for (const binding of Object.values(m.channels ?? {})) {
    if (binding.settings !== undefined) used.add('channels settings');
    if (binding.prepare !== undefined) used.add('channels prepare');
  }
  return (Object.keys(FEATURES) as Feature[]).filter((f) => used.has(f));
}

/** The features `manifest` uses that `table` (default this build's) does not implement. */
export function unsupported(
  manifest: Manifest,
  table: Readonly<Record<Feature, boolean>> = FEATURES,
): Feature[] {
  return featuresOf(manifest).filter((f) => !table[f]);
}
