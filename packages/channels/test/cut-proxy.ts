import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';

/**
 * A TCP proxy in front of a twin, on a random loopback port, that can drop every connection
 * it carries. `cut()` destroys both sides of each open connection, so the client sees a real
 * dropped connection mid-operation, not a mocked error. `bytesToClient` counts what the
 * upstream sent, so a test can cut once a transfer is under way.
 */
export interface CutProxy {
  host: string;
  port: number;
  /** Bytes sent from upstream to clients, over all connections so far. */
  readonly bytesToClient: number;
  /** Bytes sent from clients to upstream, over all connections so far. */
  readonly bytesToUpstream: number;
  /**
   * Drops every open connection, both sockets at once: `close` ends them with a FIN, `reset`
   * with a TCP RST towards the client.
   */
  cut(how?: 'close' | 'reset'): void;
  close(): Promise<void>;
}

export async function startCutProxy(upstreamHost: string, upstreamPort: number): Promise<CutProxy> {
  const pairs = new Set<[Socket, Socket]>();
  let toClient = 0;
  let toUpstream = 0;
  const server = createServer((client) => {
    const upstream = createConnection({ host: upstreamHost, port: upstreamPort });
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    const drop = (): void => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on('data', (chunk: Buffer) => {
      toUpstream += chunk.length;
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      toClient += chunk.length;
      client.write(chunk);
    });
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
    client.on('error', drop);
    upstream.on('error', drop);
    client.on('close', drop);
    upstream.on('close', drop);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const proxy: CutProxy = {
    host: '127.0.0.1',
    port,
    get bytesToClient() {
      return toClient;
    },
    get bytesToUpstream() {
      return toUpstream;
    },
    cut(how = 'close') {
      for (const [client, upstream] of pairs) {
        if (how === 'reset') client.resetAndDestroy();
        else client.destroy();
        upstream.destroy();
      }
      pairs.clear();
    },
    async close() {
      proxy.cut();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return proxy;
}
