import {
  type DestinationPolicy,
  type DestinationSettingsIssue,
  type HttpOutSettings,
  httpOutDestinationIssues,
  literalAddressIssue,
} from '@spur/channels';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The save-time destination check of CR-038 section 3 on stored or imported channel settings,
 * without the rest of the settings schema: a literal IP address the policy refuses in `host`
 * (every host-based type, REQ-CH-013), and for `http-out` a refused literal address or `http://`
 * in `url` or `auth.authUrl` (REQ-CH-009 as amended). Host names pass; the connect-time check is
 * the control. Empty when the policy is off or absent.
 */
export function channelDestinationIssues(
  policy: DestinationPolicy | undefined,
  type: unknown,
  settings: unknown,
): DestinationSettingsIssue[] {
  if (policy === undefined || !policy.enforce || !isRecord(settings)) return [];
  const issues: DestinationSettingsIssue[] = [];
  if (typeof settings.host === 'string') {
    const message = literalAddressIssue(policy, settings.host);
    if (message !== undefined) issues.push({ path: ['host'], kind: 'address', message });
  }
  if (type === 'http-out' && typeof settings.url === 'string') {
    // `auth` defaults to none in the settings schema; only `kind` and `authUrl` are read.
    const auth = (
      isRecord(settings.auth) ? settings.auth : { kind: 'none' }
    ) as HttpOutSettings['auth'];
    issues.push(...httpOutDestinationIssues(policy, { url: settings.url, auth }));
  }
  return issues;
}
