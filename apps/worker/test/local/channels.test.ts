import { DEMO_IDS } from '@spur/db';
import * as engine from '@spur/engine';
import { describe, expect, it, vi } from 'vitest';
import { buildLocalChannelRegistry, demoConfig } from '../../src/local/index.ts';
import { demoSetup, memoryRuntime, silentLog, startDemoWorker, TENANT } from './support.ts';

vi.mock('@spur/engine', async (original) => {
  const actual = await original<typeof import('@spur/engine')>();
  return {
    ...actual,
    createEngineHandlers: vi.fn(actual.createEngineHandlers),
    createIngestHandler: vi.fn(actual.createIngestHandler),
    createRunFunctions: vi.fn(actual.createRunFunctions),
  };
});

const unusedS3 = () => {
  throw new Error('no S3 client in this test');
};

describe('WP-309e the local channel registry', () => {
  it('REQ-ARC-002 Q-302 WP-309e AC5 the run functions and the stage handlers share one registry', async () => {
    const runFunctions = vi.mocked(engine.createRunFunctions);
    const handlers = vi.mocked(engine.createEngineHandlers);
    const ingest = vi.mocked(engine.createIngestHandler);
    runFunctions.mockClear();
    handlers.mockClear();
    ingest.mockClear();
    await startDemoWorker(await demoSetup());
    const registry = runFunctions.mock.calls[0]?.[0].channels;
    expect(registry).toBeDefined();
    expect(registry?.inbound('localdir')?.poll).toBeDefined();
    expect(handlers.mock.calls[0]?.[0].channels).toBe(registry);
    expect(ingest.mock.calls[0]?.[0].channels).toBe(registry);
  });

  it('REQ-ARC-002 WP-309e AC5 s3 is registered with poll under local only', () => {
    const local = buildLocalChannelRegistry('local', unusedS3);
    const memory = buildLocalChannelRegistry('memory', unusedS3);
    expect(local.inbound('s3')?.poll).toBeDefined();
    expect(local.inbound('localdir')?.poll).toBeDefined();
    expect(memory.inbound('s3')).toBeUndefined();
    expect(memory.inbound('localdir')?.poll).toBeDefined();
  });

  it('CR-038 REQ-SEC-012 WP-531 AC5 the local registry is built with the destination policy off', () => {
    const sftp = {
      host: '127.0.0.1',
      port: 2222,
      username: 'spur',
      hostKeys: [`SHA256:${'A'.repeat(43)}`],
      outboundPath: '/upload',
    };
    const http = { url: 'http://127.0.0.1:8080/in', auth: { kind: 'basic' } };
    for (const runtime of ['local', 'memory'] as const) {
      const registry = buildLocalChannelRegistry(runtime, unusedS3);
      expect(() => registry.parseSettings('sftp', 'out', sftp)).not.toThrow();
      expect(() => registry.parseSettings('http-out', 'out', http)).not.toThrow();
    }
  });

  it('Q-745 REQ-SEC-012 WP-707 AC6 database is registered for the loopback twin without TLS', () => {
    const twin = {
      host: '127.0.0.1',
      database: 'partnerdb',
      user: 'partner',
      tls: false,
      table: 'orders_in',
    };
    for (const runtime of ['local', 'memory'] as const) {
      const registry = buildLocalChannelRegistry(runtime, unusedS3);
      expect(registry.inbound('database')?.poll).toBeDefined();
      expect(() => registry.parseSettings('database', 'out', twin)).not.toThrow();
    }
  });

  it('REQ-API-009 REQ-ARC-002 WP-309e AC5 an s3 route is pollable under local and refused under memory', async () => {
    const setup = await demoSetup();
    const { adapters } = await memoryRuntime(setup);
    const config = demoConfig(setup.input, adapters.clock);
    await adapters.configSnapshots.publish(TENANT, {
      ...config,
      channels: config.channels.map((c) =>
        c.id === DEMO_IDS.channels.in ? { ...c, type: 's3', settings: { bucket: 'payloads' } } : c,
      ),
    });
    const runsUnder = (runtime: 'local' | 'memory') =>
      engine.createRunFunctions({
        adapters,
        channels: buildLocalChannelRegistry(runtime, unusedS3),
        log: silentLog,
        metrics: () => {},
      });
    const createRun = vi.spyOn(adapters.tracking, 'createRun');
    await expect(
      runsUnder('memory').runRoute(TENANT, DEMO_IDS.route, 'user-1'),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', details: { mode: 'poll' } });
    expect(createRun).not.toHaveBeenCalled();
    expect(await runsUnder('local').runRoute(TENANT, DEMO_IDS.route, 'user-1')).toMatchObject({
      trigger: 'manual',
      routeId: DEMO_IDS.route,
    });
  });
});
