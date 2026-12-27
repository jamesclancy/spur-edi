import {
  type AddressInfo,
  createConnection,
  createServer,
  type Server,
  type Socket,
} from 'node:net';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { getContainerRuntimeClient } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { DestinationResolver } from '../src/destination/index.ts';
import { createFtpChannelAdapters } from '../src/ftp/index.ts';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import { CONTRACT_BYTES, createReferenceSink, createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, TENANT } from './helpers.ts';

// WP-716 AC1 (backlog #290): the pure-ftpd twin behind a NAT. A line proxy in front of its
// control port refuses EPSV, so the client falls back to PASV, and rewrites every PASV answer
// to name a private address, as a server behind NAT announces its own. The policy is on and
// allows only the control address; the data connections must still go there.

const twin = inject('ftpTwin');
const PRIVATE = '10.0.0.5';
const SECRET_REF = 'channel/ftp-nat';

interface NatProxy {
  port: number;
  /** PASV answers rewritten to name the private address. */
  readonly rewritten: number;
  close(): Promise<void>;
}

/** Splits a stream into CRLF lines and hands each one to `line`. */
function onLines(socket: Socket, line: (text: string) => void): void {
  let buffer = '';
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('latin1');
    for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
      line(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
    }
  });
}

async function startNatProxy(upstreamHost: string, upstreamPort: number): Promise<NatProxy> {
  let rewritten = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = createConnection({ host: upstreamHost, port: upstreamPort });
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => {
        client.destroy();
        upstream.destroy();
      });
      s.on('close', () => sockets.delete(s));
    }
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
    onLines(client, (line) => {
      if (/^EPSV\b/i.test(line)) client.write('502 EPSV not available behind this NAT\r\n');
      else upstream.write(`${line}\r\n`);
    });
    onLines(upstream, (line) => {
      const pasv = /^227 (.*)\(\d+,\d+,\d+,\d+,(\d+),(\d+)\)(.*)$/.exec(line);
      if (pasv === null) {
        client.write(`${line}\r\n`);
        return;
      }
      rewritten++;
      const host = PRIVATE.replaceAll('.', ',');
      client.write(`227 ${pasv[1]}(${host},${pasv[2]},${pasv[3]})${pasv[4]}\r\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    get rewritten() {
      return rewritten;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

let proxy: NatProxy;
beforeAll(async () => {
  proxy = await startNatProxy(twin.host, twin.port);
});
afterAll(async () => {
  await proxy?.close();
});

const resolve: DestinationResolver = async () => [{ address: '127.0.0.1', family: 4 }];
const destinations = { enforce: true, allowedNetworks: ['127.0.0.1/32'] };

async function freshFolder(): Promise<string> {
  const name = `nat-${Math.random().toString(16).slice(2, 10)}`;
  const runtime = await getContainerRuntimeClient();
  const container = runtime.container.getById(twin.containerId);
  const result = await runtime.container.exec(container, [
    'sh',
    '-c',
    `mkdir -p ${twin.home}/${name}/in && chown -R ftpuser:ftpgroup ${twin.home}/${name}`,
  ]);
  if (result.exitCode !== 0) throw new Error(`exec failed: ${result.output}`);
  return `/${name}`;
}

function channel(direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000c7',
    code: `ftp-nat-${direction}`,
    name: 'FTP twin behind a NAT',
    direction,
    type: 'ftp',
    settings: settings as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

describe('ftp server behind NAT (WP-716)', () => {
  it('REQ-SEC-012 WP-716 AC1 a send and a poll succeed when PASV names a private address and only the control address is allowed', async () => {
    const folder = await freshFolder();
    const logger = captureLogger();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    const adapters = createFtpChannelAdapters({ destinations, resolve });
    registry.registerInbound(adapters.ftpInbound);
    registry.registerOutbound(adapters.ftpOutbound);
    const connection = { host: 'localhost', port: proxy.port, username: twin.username };
    // A day ahead, so the file sent now is old enough whatever the zone of the LIST times.
    const clock = new TestClock(new Date(Date.now() + 86_400_000));

    const out = channel('out', { ...connection, outboundPath: `${folder}/in` });
    const receipt = await adapters.ftpOutbound.send(
      {
        tenantId: TENANT,
        channel: out,
        runId: '0190a8f0-0000-7000-8000-0000000000e7',
        clock,
        logger,
        signal: new AbortController().signal,
      },
      {
        artifactId: '0190a8f0-0000-7000-8000-0000000000a7',
        filename: 'NAT.edi',
        size: CONTRACT_BYTES.length,
        sha256: '0'.repeat(64),
        open: async () => Readable.from([Buffer.from(CONTRACT_BYTES)]),
      },
      registry.parseSettings('ftp', 'out', out.settings) as never,
      { password: twin.password },
    );
    expect(receipt).toMatchObject({ remoteName: 'NAT.edi', bytes: CONTRACT_BYTES.length });

    const tracking = createMemoryTrackingStore({ clock });
    const sink = createReferenceSink({
      blobs: new MemoryBlobStore({ clock }),
      tracking: createMemoryTrackingStore({ clock }),
      clock,
    });
    const result = await pollChannel(
      channel('in', {
        ...connection,
        inboundPath: `${folder}/in`,
        minAgeSeconds: 0,
        postAction: 'delete',
      }),
      {
        tenantId: TENANT,
        registry,
        secrets: createStaticSecretStore({ [SECRET_REF]: { password: twin.password } }),
        state: createChannelStateStore(tracking, clock, TENANT),
        sink,
        clock,
        logger,
        runId: '0190a8f0-0000-7000-8000-0000000000e8',
      },
    );
    expect(result).toMatchObject({ received: 1, failed: 0 });
    expect(result.errorCode).toBeUndefined();
    expect(sink.received.map((r) => r.filename)).toEqual(['NAT.edi']);

    expect(proxy.rewritten).toBeGreaterThan(0);
    const ignored = logger.lines.filter((l) => l.message === 'ftp.pasv_address_ignored');
    expect(ignored.length).toBeGreaterThan(0);
    expect(ignored[0]?.data).toEqual({ channelId: '0190a8f0-0000-7000-8000-0000000000c7' });
    expect(logger.lines.filter((l) => l.message === 'channel.destination-refused')).toEqual([]);
    expect(JSON.stringify(logger.lines)).not.toContain(PRIVATE);
  });
});
