import type { ConfigChangeRec } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { bundleChannelSettingsFault } from '../src/sources/bundles.ts';
import { channelInputErrors } from '../src/sources/channels.ts';
import { clock, offlineChannelClients } from './fakes.ts';

// WP-855: a schedule the store would refuse is refused when the channel is saved or imported,
// where it used to fail the sync of every schedule of the tenant with only a log line.
const registry = apiChannelRegistry({
  ...offlineChannelClients,
  clock,
  localdir: true,
  destinations: { enforce: false, allowedNetworks: [] },
});
const input = (scheduleCron: string | null, timezone = 'UTC') => ({
  type: 'localdir',
  direction: 'in' as const,
  settings: { folder: '/in' },
  scheduleCron,
  timezone,
});

describe('WP-855 REQ-CH-002 a channel schedule is checked on save', () => {
  it('AC2 refuses an invalid cron on scheduleCron, under every scheduler', () => {
    for (const scheduler of ['node-cron', 'eventbridge'] as const) {
      expect(channelInputErrors(registry, input('every 5 minutes'), scheduler)).toEqual([
        expect.objectContaining({ field: ['input', 'scheduleCron'], code: 'CONFIG_INVALID' }),
      ]);
      expect(channelInputErrors(registry, input('*/5 * * * *'), scheduler)).toEqual([]);
      expect(channelInputErrors(registry, input(null), scheduler)).toEqual([]);
    }
  });

  it('AC3 refuses a cron with seconds only where EventBridge Scheduler runs it', () => {
    expect(channelInputErrors(registry, input('* * * * * *'))).toEqual([]);
    expect(channelInputErrors(registry, input('* * * * * *'), 'eventbridge')).toHaveLength(1);
  });

  it('AC4 a bundle channel with an invalid cron or time zone is refused, naming the channel', () => {
    const change = (cron: string | null, timezone?: string) =>
      [
        { entityType: 'channel', code: 'acme-in', after: input(cron, timezone) },
      ] as unknown as ConfigChangeRec[];
    const fault = bundleChannelSettingsFault(registry, change('every 5 minutes', 'Mars/Base'));
    expect(fault?.code).toBe('CONFIG_INVALID');
    expect(fault?.message).toContain('channels acme-in scheduleCron');
    expect(fault?.message).toContain('channels acme-in timezone');
    expect(fault?.message).not.toContain('every 5');
    expect(bundleChannelSettingsFault(registry, change('* * * * * *'))).toBeUndefined();
    expect(
      bundleChannelSettingsFault(registry, change('* * * * * *'), 'eventbridge')?.message,
    ).toContain('scheduleCron');
  });
});
