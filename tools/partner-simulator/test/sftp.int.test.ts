import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { defaultContextParts, type SimContext, systemClock } from '../src/context.ts';
import { invoicD96a } from '../src/documents.ts';
import {
  buildContrl,
  CONTRL_ACCEPTED,
  edifactShapeProblems,
  parseEdifact,
  sniffEdifact,
} from '../src/edifact.ts';
import { chaosDocuments, runChaos } from '../src/personas/chaos.ts';
import { runRetailco } from '../src/personas/retailco.ts';
import { SeededRandom } from '../src/random.ts';
import type { RemoteFolder } from '../src/remote.ts';
import { connectSftpFolder, hostKeyFingerprint, type SftpEndpoint } from '../src/sftp.ts';
import { WebhookInbox } from '../src/webhook.ts';
import { chaos, every, retailco } from './helpers.ts';

// RetailCo and Chaos Partner against the atmoz/sftp twin pinned in docker/compose.yaml, on a
// random host port (Testcontainers), with the twin's host keys pinned.

const PASSWORD = 'test-only-sftp-password';
let container: StartedTestContainer;
let endpoint: SftpEndpoint;
let driver: RemoteFolder;

function composeSftpImage(): string {
  const file = join(import.meta.dirname, '../../../docker/compose.yaml');
  return (parse(readFileSync(file, 'utf8')) as { services: { sftp: { image: string } } }).services
    .sftp.image;
}

beforeAll(async () => {
  container = await new GenericContainer(composeSftpImage())
    .withCommand([`spur:${PASSWORD}:1001::upload`])
    .withExposedPorts(22)
    .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
    .start();
  const prints = await container.exec([
    'sh',
    '-c',
    'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
  ]);
  const hostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
  expect(hostKeys.length).toBeGreaterThan(0);
  endpoint = {
    host: container.getHost(),
    port: container.getMappedPort(22),
    username: 'spur',
    password: PASSWORD,
    hostKeys,
  };
  driver = await connectSftpFolder(endpoint);
});

afterAll(async () => {
  await driver?.close();
  await container?.stop();
});

const context = (seed: string): SimContext => ({
  ...defaultContextParts,
  seed,
  clock: systemClock,
  sftp: endpoint,
  as2StubRoot: '/nonexistent',
  webhooks: new WebhookInbox(),
});

describe('personas over the SFTP twin', () => {
  it('AC2 AC5 refuses a server whose host key is not pinned', async () => {
    const wrong = { ...endpoint, hostKeys: [hostKeyFingerprint(Buffer.from('not the twin key'))] };
    await expect(connectSftpFolder(wrong)).rejects.toThrow(/^SFTP connection failed$/);
    // The right pins still connect, so the refusal comes from the pin check.
    await (await connectSftpFolder(endpoint)).close();
    const [result] = await runRetailco(retailco(), { ...context('int-wrong-pin'), sftp: wrong });
    expect(result).toMatchObject({ sent: 0, mismatches: ['sftp upload failed'] });
  });

  it('AC2 RetailCo uploads ORDERS D96A and accepts INVOIC and CONTRL from its return folder', async () => {
    const p = retailco({
      timing: { responseTimeoutSeconds: 30, pollIntervalMs: 200, settleMs: 0 },
    });
    const ctx = context('int-retailco');
    // A stand-in for Spur, over its own SFTP session.
    const stop = every(200, async () => {
      const names = await driver.list(p.channel.uploadDir).catch(() => []);
      for (const name of names) {
        const env = sniffEdifact((await driver.get(p.channel.uploadDir, name)).toString('latin1'));
        if (!env || (await driver.list(p.channel.returnDir)).includes(`contrl-${env.ref}.edi`))
          continue;
        const contrl = buildContrl({
          from: ['SPUR', 'ZZ'],
          to: ['RETAILCO', 'ZZ'],
          prepared: ['261221', '1000'],
          ref: '1',
          acknowledged: { ref: env.ref, sender: ['RETAILCO'], recipient: ['SPUR'] },
          action: CONTRL_ACCEPTED,
        });
        const invoice = invoicD96a(
          new SeededRandom(env.ref),
          { id: 'SPUR', qualifier: 'ZZ' },
          { id: 'RETAILCO', qualifier: 'ZZ' },
        );
        await driver.put(p.channel.returnDir, `invoic-${env.ref}.edi`, Buffer.from(invoice.text));
        await driver.put(p.channel.returnDir, `contrl-${env.ref}.edi`, Buffer.from(contrl));
      }
    });
    try {
      const [result] = await runRetailco(p, ctx);
      expect(result).toMatchObject({ sent: 1, expected: 2, received: 2, mismatches: [] });
    } finally {
      stop();
    }
    // Without answers, the missing documents are mismatches.
    const [missing] = await runRetailco(
      retailco({ timing: { responseTimeoutSeconds: 1, pollIntervalMs: 200, settleMs: 0 } }),
      context('int-retailco-2'),
    );
    expect(missing?.mismatches).toEqual(['missing CONTRL', 'missing INVOIC']);
  });

  it('AC5 Chaos Partner produces every fault over SFTP and through the fault proxy', async () => {
    const p = chaos({
      timing: { responseTimeoutSeconds: 10, pollIntervalMs: 200, settleMs: 0 },
      faults: {
        ...chaos().faults,
        ackDelaySeconds: 1,
        latencyMs: 100,
        bytesPerSecond: 256 * 1024,
        dropAfterBytes: 32 * 1024,
        flakyFileLines: 3000,
      },
    });
    const invoice = invoicD96a(
      new SeededRandom('int'),
      { id: 'SPUR', qualifier: 'ZZ' },
      { id: 'CHAOS', qualifier: 'ZZ' },
    );
    await driver.put(p.channel.returnDir, invoice.name, Buffer.from(invoice.text));
    const ctx = context('int-chaos');
    const results = await runChaos(p, ctx);
    expect(results.map((r) => [r.scenario, r.mismatches])).toEqual(p.scenarios.map((s) => [s, []]));
    const docs = chaosDocuments(p, ctx.seed);
    const uploaded = await driver.list(p.channel.uploadDir);
    expect(uploaded).toEqual(
      expect.arrayContaining([
        docs.separators.name,
        docs.duplicate.name,
        ...docs.reused.map((d) => d.name),
        docs.slow.name,
        docs.flaky.name,
      ]),
    );
    const separators = (await driver.get(p.channel.uploadDir, docs.separators.name)).toString(
      'latin1',
    );
    expect(parseEdifact(separators)?.separators.element).toBe('*');
    expect(edifactShapeProblems(separators)).toEqual([]);
    // The retry after the dropped session left the whole file.
    expect((await driver.get(p.channel.uploadDir, docs.flaky.name)).toString('latin1')).toBe(
      docs.flaky.text,
    );
    const acks = uploaded.filter((n) => n.startsWith('chaos-contrl-'));
    expect(acks.sort()).toEqual([
      `chaos-contrl-late-${invoice.ref}.edi`,
      `chaos-contrl-rejecting-${invoice.ref}.edi`,
    ]);
  });
});
