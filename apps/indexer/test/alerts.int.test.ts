import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createMemoryTrackingStore,
  MemoryConfigSnapshots,
  MemorySearchIndex,
  MemorySecretStore,
  silentLogger,
  TestClock,
} from '@spur/adapters-local';
import { createWebhookClient, type DestinationPolicy } from '@spur/channels';
import type { AlertRule } from '@spur/domain';
import { BehaviourTable, CaptureStore } from '@spur/partner-simulator/src/capture.ts';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import type { Mailer } from '@spur/ports';
import { makeConfig } from '@spur/ports/contract';
import nodemailer from 'nodemailer';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AlertDeps, createAlertEvaluator } from '../src/alerts.ts';
import { createStreamsHandler } from '../src/streams.ts';
import { artifactItem, streamRecord, TENANT_A, WINDOW } from './support.ts';

// WP-713 against the local stack's twins: Mailpit (the image docker/compose.yaml pins, from
// Testcontainers on random ports) and the partner simulator's HTTP capture area, in process on
// a random port. Under `local` the destination policy is off, as for `http-out` channels.

const NOW = '2026-11-20T10:01:00.000Z';
const P = '0190a000-0000-7000-8000-0000000000c1';
const PAYLOAD = 'UNB+UNOA:3+SECRET-PAYLOAD-TEXT';
const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };
const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };

function mailpitImage(): string {
  const file = fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url));
  const image = /^ {2}mailpit:\n {4}image: (\S+)$/m.exec(readFileSync(file, 'utf8'))?.[1];
  if (image === undefined) throw new Error('docker/compose.yaml has no mailpit image');
  return image;
}

let mailpit: StartedTestContainer;
let mailpitApi = '';
let mailer: Mailer & { close(): void };
let simulator: Awaited<ReturnType<typeof startSimulatorService>>;
const captures = new CaptureStore();
const behaviours = new BehaviourTable();

beforeAll(async () => {
  mailpit = await new GenericContainer(mailpitImage())
    .withEnvironment({ MP_SMTP_AUTH_ACCEPT_ANY: 'true', MP_SMTP_AUTH_ALLOW_INSECURE: 'true' })
    .withExposedPorts(1025, 8025)
    .withWaitStrategy(Wait.forHttp('/readyz', 8025))
    .withStartupTimeout(120_000)
    .start();
  mailpitApi = `http://${mailpit.getHost()}:${mailpit.getMappedPort(8025)}/api/v1`;
  // SPEC-Q-858: a Mailer over the stack's SMTP twin; the local adapter set has a memory one.
  const transport = nodemailer.createTransport({
    host: mailpit.getHost(),
    port: mailpit.getMappedPort(1025),
    secure: false,
    ignoreTLS: true,
  });
  mailer = {
    async send({ to, subject, text }) {
      await transport.sendMail({ from: 'alerts@spur.test', to, subject, text });
    },
    close: () => transport.close(),
  };
  simulator = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [],
    webhooks: new WebhookInbox(),
    captures,
    behaviours,
    context: () => {
      throw new Error('no persona runs here');
    },
  });
});

afterAll(async () => {
  mailer?.close();
  await simulator?.close();
  await mailpit?.stop();
});

async function world(rules: (hookRef: string) => AlertRule[], policy = OFF, path = '/hook') {
  const clock = new TestClock(NOW);
  const config = new MemoryConfigSnapshots();
  const secrets = new MemorySecretStore();
  const hookRef = `alert/${TENANT_A}/${randomUUID()}`;
  await config.publish(TENANT_A, { ...makeConfig(TENANT_A, 'c'), alertRules: rules(hookRef) });
  const host = policy.enforce ? `https://localhost:${simulator.port}` : simulator.url;
  await secrets.put(hookRef, { url: `${host}/capture${path}` });
  const lines: string[] = [];
  const metrics: string[] = [];
  const webhooks = createWebhookClient(policy);
  const deps: AlertDeps = {
    config,
    tracking: createMemoryTrackingStore({ clock }),
    secrets,
    mailer,
    webhooks,
    clock,
    metrics: { emit: (name) => metrics.push(name) },
    logger: { warn: (m, d) => lines.push(JSON.stringify({ m, ...d })), error: silentLogger.error },
    consoleUrl: 'https://console.spur.test',
  };
  const search = new MemorySearchIndex();
  const handler = createStreamsHandler({
    search,
    clock,
    metrics: { emit() {} },
    logger: silentLogger,
    alerts: createAlertEvaluator(deps),
  });
  return { handler, search, lines, metrics, close: () => webhooks.close() };
}

const failedItem = (id: string) =>
  artifactItem(TENANT_A, {
    id,
    status: 'error',
    fromPartnerId: P,
    updatedAt: NOW,
    error: { code: 'PARSE_SYNTAX', message: `bad segment ${PAYLOAD}` },
  });

const capturedAt = (path: string) => captures.list(`/capture${path}`, 0);

describe('WP-713 alert delivery on the local stack', () => {
  it('WP-713 AC4 REQ-CON-008 Mailpit receives one message with rule, artifact, code, partner, time and link, and no payload', async () => {
    await fetch(`${mailpitApi}/messages`, { method: 'DELETE' });
    const w = await world(() => [
      {
        name: 'syntax',
        on: { errorCodes: ['PARSE_SYNTAX'] },
        notify: { kind: 'email', to: ['ops@example.com'] },
      },
    ]);
    const ids = Array.from({ length: 100 }, () => randomUUID());
    const Records = ids.map((id, n) => streamRecord(String(n), failedItem(id)));
    expect(await w.handler({ Records })).toEqual({ batchItemFailures: [] });
    await w.close();
    const list = (await (await fetch(`${mailpitApi}/messages`)).json()) as {
      messages: { ID: string; Subject: string; To: { Address: string }[] }[];
    };
    expect(list.messages.map((m) => [m.Subject, m.To.map((t) => t.Address)])).toEqual([
      ['Spur alert: syntax', ['ops@example.com']],
    ]);
    const message = (await (
      await fetch(`${mailpitApi}/message/${list.messages[0]?.ID}`)
    ).json()) as {
      Text: string;
    };
    const link = `https://console.spur.test/t/${TENANT_A}/errors?code=PARSE_SYNTAX&partnerId=${P}`;
    for (const part of ['Rule: syntax', ids[0] as string, 'PARSE_SYNTAX', P, NOW, link]) {
      expect(message.Text).toContain(part);
    }
    expect(message.Text).not.toContain('SECRET-PAYLOAD');
  });

  it('WP-713 AC5 the partner simulator receives the CR-042 JSON body', async () => {
    const w = await world(
      (ref) => [
        { name: 'hook', on: { partnerIds: [P] }, notify: { kind: 'webhook', urlSecretRef: ref } },
      ],
      OFF,
      '/ac5',
    );
    const id = randomUUID();
    await w.handler({ Records: [streamRecord('1', failedItem(id))] });
    await w.close();
    const [capture] = capturedAt('/ac5');
    expect(capture?.headers['content-type']).toBe('application/json');
    const body = JSON.parse(captures.get(capture?.id ?? '')?.body.toString() ?? '{}');
    expect(body).toEqual({
      text: expect.stringContaining(`"hook": artifact ${id}, error PARSE_SYNTAX`),
      spur: {
        rule: 'hook',
        tenant: TENANT_A,
        artifactId: id,
        errorCode: 'PARSE_SYNTAX',
        partnerId: P,
        at: NOW,
        consoleUrl: `https://console.spur.test/t/${TENANT_A}/errors?code=PARSE_SYNTAX&partnerId=${P}`,
      },
    });
    expect(JSON.stringify(body)).not.toContain('SECRET-PAYLOAD');
  });

  it('WP-713 AC5 REQ-SEC-012 under aws a URL whose host resolves to loopback is refused and logged, not sent', async () => {
    const w = await world(
      (ref) => [
        { name: 'hook', on: { partnerIds: [P] }, notify: { kind: 'webhook', urlSecretRef: ref } },
      ],
      ON,
      '/refused',
    );
    await w.handler({ Records: [streamRecord('1', failedItem(randomUUID()))] });
    await w.close();
    expect(capturedAt('/refused')).toEqual([]);
    expect(w.lines.map((l) => JSON.parse(l))).toEqual([
      { m: 'alert.delivery_failed', rule: 'hook', code: 'CHANNEL_UNREACHABLE' },
    ]);
    expect(w.metrics).toEqual(['AlertDeliveryFailures']);
  });

  it('WP-713 AC6 a webhook that answers 500 is retried once, then logged and counted; the batch succeeds and the index is updated', async () => {
    behaviours.set('/capture/ac6', { status: 500, times: null, delayMs: 0, drop: false });
    const w = await world(
      (ref) => [
        { name: 'hook', on: { partnerIds: [P] }, notify: { kind: 'webhook', urlSecretRef: ref } },
      ],
      OFF,
      '/ac6',
    );
    const id = randomUUID();
    expect(await w.handler({ Records: [streamRecord('1', failedItem(id))] })).toEqual({
      batchItemFailures: [],
    });
    await w.close();
    expect(capturedAt('/ac6').map((c) => c.answeredStatus)).toEqual([500, 500]);
    expect(w.lines.map((l) => JSON.parse(l))).toEqual([
      { m: 'alert.delivery_failed', rule: 'hook', code: 'CHANNEL_REJECTED' },
    ]);
    expect(w.metrics).toEqual(['AlertDeliveryFailures']);
    const page = await w.search.query(TENANT_A, WINDOW, {});
    expect(page.items.map((d) => [d.id, d.status])).toEqual([[id, 'error']]);
  });
});
