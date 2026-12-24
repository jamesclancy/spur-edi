import { MemoryS3Server } from '@spur/channels/testing';
import { DEMO_IDS, DEMO_SAMPLE_ORDERS } from '@spur/db';
import { createRunFunctions } from '@spur/engine';
import { describe, expect, it, vi } from 'vitest';
import { buildLocalChannelRegistry, demoConfig, startEventSources } from '../../src/local/index.ts';
import {
  demoSetup,
  indexedInboundFiles,
  memoryRuntime,
  silentLog,
  TENANT,
  waitFor,
} from './support.ts';

// The polling twin of S3 inbox events (Q-012): objects under t/<tenant>/inbox/<channel>/.

describe('startEventSources inbox twin (WP-310)', () => {
  it('Q-012 receives each inbox object once, and a restart repeats it in the same run', async () => {
    const setup = await demoSetup();
    const { adapters } = await memoryRuntime(setup);
    await adapters.configSnapshots.publish(TENANT, demoConfig(setup.input, adapters.clock));
    const server = new MemoryS3Server({ clock: adapters.clock });
    server.createBucket('payloads');
    const key = `t/${TENANT}/inbox/${DEMO_IDS.channels.in}/upload-1.edi`;
    server.putObject('payloads', key, Buffer.from(DEMO_SAMPLE_ORDERS));
    const runs = createRunFunctions({
      adapters,
      channels: buildLocalChannelRegistry('memory', () => {
        throw new Error('no S3 client');
      }),
      log: silentLog,
      metrics: () => {},
    });
    const watch = vi.spyOn(runs, 'watchFolder');
    const start = () =>
      startEventSources({
        runs,
        configSnapshots: adapters.configSnapshots,
        tenants: [TENANT],
        log: silentLog,
        stableMs: 50,
        rescanMs: 1_000,
        inbox: {
          bucket: 'payloads',
          client: server.factory({ region: 'us-east-1', forcePathStyle: true }),
        },
        inboxPollMs: 60_000,
      });

    const first = await start();
    expect(watch).toHaveBeenCalledTimes(1);
    await first.pollInbox();
    await first.pollInbox();
    await first.close();
    const [file] = await waitFor(async () => {
      const found = await indexedInboundFiles(adapters.search);
      return found.length > 0 ? found : undefined;
    });
    expect(file).toMatchObject({ filename: 'upload-1.edi', channelId: DEMO_IDS.channels.in });

    const again = await start();
    await again.pollInbox();
    await again.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await indexedInboundFiles(adapters.search)).toHaveLength(1);
  });
});
