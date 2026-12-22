import { type AddressInfo, connect, createServer, type Socket } from 'node:net';

/** Faults for one proxied TCP connection (the Chaos Partner's slow and flaky SFTP). */
export interface FaultPlan {
  /** Added to every chunk, in both directions. */
  latencyMs?: number;
  /** Bandwidth cap per direction. */
  bytesPerSecond?: number;
  /** Close both sides once this many bytes have come from the client. */
  dropAfterBytes?: number;
}

export interface FaultProxyOptions {
  target: { host: string; port: number };
  /** One plan for every connection, or a plan per connection (0 for the first). */
  plan: FaultPlan | ((connection: number) => FaultPlan);
  /** Default 127.0.0.1, on a random free port. */
  host?: string;
}

export interface FaultProxy {
  host: string;
  port: number;
  /** Connections accepted so far. */
  readonly connections: number;
  /** Connections the proxy dropped on purpose. */
  readonly dropped: number;
  close(): Promise<void>;
}

/**
 * Pipes `from` into `to` with latency and a bandwidth cap. Bytes keep their order: each slice is
 * released at max(arrival + latency, release of the previous slice) plus its length at the
 * capped rate.
 */
function shaped(
  from: Socket,
  to: Socket,
  plan: FaultPlan,
  onBytes?: (total: number) => boolean,
): void {
  const latency = plan.latencyMs ?? 0;
  const rate = plan.bytesPerSecond;
  let lineFreeAt = 0;
  let total = 0;
  let pending = 0;
  let ended = false;
  from.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (onBytes && !onBytes(total)) return;
    if (latency === 0 && rate === undefined) {
      to.write(chunk);
      return;
    }
    const now = performance.now();
    // Slices of about 50 ms at the capped rate, each released once it has "crossed the line".
    const sliceSize = rate ? Math.max(1, Math.floor(rate / 20)) : chunk.length;
    for (let offset = 0; offset < chunk.length; offset += sliceSize) {
      const slice = chunk.subarray(offset, offset + sliceSize);
      lineFreeAt = Math.max(now + latency, lineFreeAt) + (rate ? (slice.length / rate) * 1000 : 0);
      pending += 1;
      setTimeout(() => {
        pending -= 1;
        if (!to.destroyed) to.write(slice);
        if (ended && pending === 0) to.end();
      }, lineFreeAt - now);
    }
  });
  from.on('end', () => {
    ended = true;
    if (pending === 0) to.end();
  });
}

/** An in-house TCP fault proxy in front of a twin (AC5): latency, bandwidth cap, drops. */
export async function startFaultProxy(options: FaultProxyOptions): Promise<FaultProxy> {
  let connections = 0;
  let dropped = 0;
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const index = connections;
    connections += 1;
    const plan = typeof options.plan === 'function' ? options.plan(index) : options.plan;
    const upstream = connect(options.target.port, options.target.host);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => {
        client.destroy();
        upstream.destroy();
      });
    }
    let isDropped = false;
    shaped(client, upstream, plan, (total) => {
      if (isDropped) return false;
      if (plan.dropAfterBytes !== undefined && total > plan.dropAfterBytes) {
        isDropped = true;
        dropped += 1;
        client.resetAndDestroy();
        upstream.destroy();
        return false;
      }
      return true;
    });
    shaped(upstream, client, plan);
  });
  const host = options.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  return {
    host,
    port: (server.address() as AddressInfo).port,
    get connections() {
      return connections;
    },
    get dropped() {
      return dropped;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
