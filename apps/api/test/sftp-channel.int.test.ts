import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { parse } from 'yaml';
import { type ConfigEnv, headersFor, startConfigEnv } from './config-env.ts';
import { gql } from './fakes.ts';

// AC10 of WP-502: `testChannel` through the real sftp adapter against the atmoz/sftp twin pinned
// in docker/compose.yaml, on a random host port.
const env = inject('env');
const as = headersFor(env);
const PASSWORD = randomBytes(12).toString('hex');
let ctx: ConfigEnv;
let twin: StartedTestContainer;
let hostKeys: string[];

beforeAll(async () => {
  const compose = parse(
    readFileSync(fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url)), 'utf8'),
  ) as { services: { sftp: { image: string } } };
  [ctx, twin] = await Promise.all([
    startConfigEnv(env, 'spur_wp502_sftp'),
    new GenericContainer(compose.services.sftp.image)
      .withCommand([`spur:${PASSWORD}:1001::upload`])
      .withExposedPorts(22)
      .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
      .start(),
  ]);
  const prints = await twin.exec([
    'sh',
    '-c',
    'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
  ]);
  hostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
});
afterAll(async () => {
  await Promise.all([ctx?.close(), twin?.stop()]);
});

describe('AC10 REQ-CH-005 testChannel against the SFTP twin', () => {
  it('REQ-CH-005 ok with latency; CHANNEL_AUTH for a wrong password', async () => {
    const created = await gql(
      ctx.yoga,
      `mutation ($input: ChannelInput!) { upsertChannel(input: $input) { channel { id } errors { field message } } }`,
      await as('developer'),
      {
        input: {
          code: 'SFTP',
          name: 'Twin',
          direction: 'OUT',
          type: 'sftp',
          settings: {
            host: twin.getHost(),
            port: twin.getMappedPort(22),
            username: 'spur',
            hostKeys,
            outboundPath: '/upload',
          },
        },
      },
    );
    expect(created.body.data.upsertChannel.errors).toEqual([]);
    const { id } = created.body.data.upsertChannel.channel;
    const testWith = async (password: string) => {
      await gql(
        ctx.yoga,
        'mutation ($id: ID!, $s: JSON!) { setChannelSecret(channelId: $id, secret: $s) { errors { code } } }',
        await as('admin'),
        { id, s: { password } },
      );
      const { body } = await gql(
        ctx.yoga,
        'mutation ($id: ID!) { testChannel(id: $id) { ok latencyMs errorCode message } }',
        await as('developer'),
        { id },
      );
      return body.data.testChannel;
    };
    expect(await testWith(PASSWORD)).toEqual({
      ok: true,
      latencyMs: expect.any(Number),
      errorCode: null,
      message: null,
    });
    const denied = await testWith('not-the-password');
    expect(denied).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    expect(JSON.stringify(denied)).not.toContain('not-the-password');
  });
});
