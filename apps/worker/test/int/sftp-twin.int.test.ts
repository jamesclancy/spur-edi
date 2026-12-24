import { readFileSync } from 'node:fs';
import { DEMO_IDS, DEMO_SAMPLE_ORDERS } from '@spur/db';
import type { CompiledConfig } from '@spur/ports';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demoConfig } from '../../src/local/index.ts';
import { demoSetup, startDemoWorker, TENANT, waitFor } from '../local/support.ts';

// WP-310b AC4: the local worker polls an `sftp` channel of the compose SFTP twin on its cron and
// delivers on an `sftp` outbound leg, on memory adapters (`pnpm dev:lite`) and a random host port.

const USER = 'spur';
const PASSWORD = 'int-test-sftp-password';
const SECRET_REF = 'channel/sftp-twin';

/** The atmoz/sftp image pinned in docker/compose.yaml. */
function composeSftpImage(): string {
  const compose = readFileSync(new URL('../../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = /^ {2}sftp:\n {4}image: (\S+)$/m.exec(compose)?.[1];
  if (image === undefined) throw new Error('docker/compose.yaml has no sftp image');
  return image;
}

let container: StartedTestContainer;
let connection: { host: string; port: number; username: string; hostKeys: string[] };

async function exec(command: string): Promise<string> {
  const result = await container.exec(['sh', '-c', command]);
  if (result.exitCode !== 0) throw new Error(`exec failed: ${command}: ${result.output}`);
  return result.output;
}

beforeAll(async () => {
  container = await new GenericContainer(composeSftpImage())
    .withCommand([`${USER}:${PASSWORD}:1001::upload`])
    .withExposedPorts(22)
    .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
    .start();
  const prints = await exec('for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done');
  connection = {
    host: container.getHost(),
    port: container.getMappedPort(22),
    username: USER,
    hostKeys: [...prints.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]),
  };
  await exec(`mkdir -p /home/${USER}/upload/in /home/${USER}/upload/out`);
  await exec(`chown -R 1001 /home/${USER}/upload`);
});

afterAll(async () => {
  await container?.stop();
});

/** The demo route with both channels on the SFTP twin, the inbound one polled every second. */
function sftpConfig(config: CompiledConfig): CompiledConfig {
  return {
    ...config,
    channels: config.channels.map((c) => {
      if (c.id === DEMO_IDS.channels.in) {
        return {
          ...c,
          type: 'sftp',
          secretRef: SECRET_REF,
          // node-cron's optional seconds field: a tick every second.
          scheduleCron: '* * * * * *',
          settings: { ...connection, inboundPath: '/upload/in', minAgeSeconds: 0 },
        };
      }
      if (c.id === DEMO_IDS.channels.out) {
        return {
          ...c,
          type: 'sftp',
          secretRef: SECRET_REF,
          settings: { ...connection, outboundPath: '/upload/out' },
        };
      }
      return c;
    }),
  };
}

describe('local worker on the SFTP twin (WP-310b)', () => {
  it('REQ-CH-002 WP-310b AC4 a cron poll of an sftp channel receives a file and delivers it over sftp', async () => {
    // No folder watch sees anything here: the file is only on the twin.
    const setup = await demoSetup({ SPUR_AS2_STUB_DIR: '/nonexistent-as2-stub' });
    const worker = await startDemoWorker(setup, {
      publishSnapshots: async (adapters) => {
        await adapters.secrets.put(SECRET_REF, { password: PASSWORD });
        await adapters.configSnapshots.publish(
          TENANT,
          sftpConfig(demoConfig(setup.input, adapters.clock)),
        );
      },
    });
    const { tracking } = worker.runtime.adapters;

    const encoded = Buffer.from(DEMO_SAMPLE_ORDERS).toString('base64');
    await exec(
      `echo ${encoded} | base64 -d > /home/${USER}/upload/orders.part && ` +
        `chown 1001 /home/${USER}/upload/orders.part && ` +
        `mv /home/${USER}/upload/orders.part /home/${USER}/upload/in/orders.edi`,
    );

    const [name] = await waitFor(async () => {
      const listed = (await exec(`ls -1 /home/${USER}/upload/out`))
        .split('\n')
        .map((n) => n.trim())
        .filter((n) => n !== '' && !n.startsWith('.'));
      return listed.length > 0 ? listed : undefined;
    }, 60_000);
    const written = JSON.parse(await exec(`cat '/home/${USER}/upload/out/${name}'`));
    expect(written).toMatchObject({ header: { orderNumber: 'PO-DEMO-1' } });

    const page = await tracking.listRuns(TENANT, { trigger: ['schedule'] });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items[0]).toMatchObject({ trigger: 'schedule', routeId: DEMO_IDS.route });
  });
});
