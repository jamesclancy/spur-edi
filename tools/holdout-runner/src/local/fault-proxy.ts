import { type AddressInfo, connect, createServer, type Socket } from 'node:net';

// The per-scenario TCP fault proxy (CR-037 section 11, WP-314n), modelled on the partner
// simulator's (`tools/partner-simulator/src/fault-proxy.ts`, WP-408) but with a mode that a fault
// step changes while connections are open. It listens on a free loopback port and forwards to
// one twin; the scenario binds its channel's host and port to it, so only that scenario's
// connections pass through it. Nothing is logged, and no byte is kept beyond its forwarding.

/** How the proxy answers: as the twin would (`clear`), or with one fault. */
export type ProxyMode =
  | { mode: 'clear' }
  /** New connections are reset at once, and open ones are dropped. */
  | { mode: 'down' }
  /** `latencyMs` added to every chunk in both directions, with an optional bandwidth cap. */
  | { mode: 'slow'; latencyMs: number; bytesPerSecond?: number | undefined }
  /** Each connection is dropped once `afterBytes` bytes have passed it, both ways together. */
  | { mode: 'cut'; afterBytes: number };

export interface FaultProxy {
  readonly host: string;
  readonly port: number;
  /** Connections accepted, reset or dropped by a fault (`down` or `cut`), for tests. */
  readonly stats: { readonly accepted: number; readonly faulted: number };
  /** Changes the mode for open and new connections. */
  set(mode: ProxyMode): void;
  /** Drops every connection and stops listening. Safe to call again. */
  close(): Promise<void>;
}

interface Connection {
  client: Socket;
  upstream: Socket;
  /** Bytes passed both ways since the `cut` fault began (or the connection opened under it). */
  cutBytes: number;
}

/** Starts a proxy to `target` on a free port of 127.0.0.1. */
export async function startFaultProxy(target: { host: string; port: number }): Promise<FaultProxy> {
  let mode: ProxyMode = { mode: 'clear' };
  const open = new Set<Connection>();
  const stats = { accepted: 0, faulted: 0 };

  const drop = (c: Connection): void => {
    if (!open.delete(c)) return;
    stats.faulted += 1;
    c.client.resetAndDestroy();
    c.upstream.destroy();
  };

  /**
   * Forwards `from` to `to` under the current mode. Bytes keep their order: a chunk waits for the
   * release of the one before it, so a `clear` after `slow` does not overtake delayed bytes.
   */
  const forward = (c: Connection, from: Socket, to: Socket): void => {
    let lineFreeAt = 0;
    let ended = false;
    /** Delayed chunks in order, written by one timer: separate timers could fire out of order. */
    const queue: { at: number; chunk: Buffer }[] = [];
    let timer: NodeJS.Timeout | undefined;
    const drain = () => {
      timer = undefined;
      while (queue.length > 0 && (queue[0]?.at ?? 0) <= performance.now() + 1) {
        const { chunk } = queue.shift() as { chunk: Buffer };
        if (!to.destroyed) to.write(chunk);
      }
      if (queue.length > 0) timer = setTimeout(drain, (queue[0]?.at ?? 0) - performance.now());
      else if (ended && !to.destroyed) to.end();
    };
    const release = (chunk: Buffer, at: number) => {
      queue.push({ at, chunk });
      timer ??= setTimeout(drain, at - performance.now());
    };
    to.once('close', () => {
      clearTimeout(timer);
      queue.length = 0;
    });
    from.on('data', (chunk: Buffer) => {
      if (!open.has(c)) return;
      let data = chunk;
      let cutNow = false;
      if (mode.mode === 'cut') {
        const room = mode.afterBytes - c.cutBytes;
        c.cutBytes += chunk.length;
        if (chunk.length >= room) {
          data = chunk.subarray(0, Math.max(0, room));
          cutNow = true;
        }
      }
      const now = performance.now();
      if (mode.mode === 'slow') {
        const rate = mode.bytesPerSecond;
        // Slices of about 50 ms at the capped rate, each released once it has "crossed the line".
        const size = rate === undefined ? data.length : Math.max(1, Math.floor(rate / 20));
        for (let offset = 0; offset < data.length; offset += size) {
          const slice = data.subarray(offset, offset + size);
          lineFreeAt =
            Math.max(now + mode.latencyMs, lineFreeAt) +
            (rate === undefined ? 0 : (slice.length / rate) * 1000);
          release(slice, lineFreeAt);
        }
      } else if (queue.length > 0) {
        lineFreeAt = Math.max(now, lineFreeAt);
        release(data, lineFreeAt);
      } else if (cutNow) {
        // What fits under `afterBytes` goes first, then the connection drops.
        if (data.length > 0) to.write(data, () => drop(c));
        else drop(c);
        return;
      } else if (data.length > 0) {
        to.write(data);
      }
      // Behind bytes still delayed by an earlier `slow`: drop once they have gone.
      if (cutNow) setTimeout(() => drop(c), Math.max(0, lineFreeAt - now));
    });
    from.on('end', () => {
      ended = true;
      if (queue.length === 0 && !to.destroyed) to.end();
    });
  };

  const server = createServer((client) => {
    stats.accepted += 1;
    if (mode.mode === 'down') {
      stats.faulted += 1;
      client.resetAndDestroy();
      return;
    }
    const upstream = connect(target.port, target.host);
    const c: Connection = { client, upstream, cutBytes: 0 };
    open.add(c);
    const close = () => {
      open.delete(c);
      client.destroy();
      upstream.destroy();
    };
    for (const s of [client, upstream]) {
      s.on('error', close);
      s.on('close', close);
    }
    forward(c, client, upstream);
    forward(c, upstream, client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  let closing: Promise<void> | undefined;
  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    stats,
    set(next) {
      mode = next;
      if (next.mode === 'down') for (const c of [...open]) drop(c);
      if (next.mode === 'cut') for (const c of open) c.cutBytes = 0;
    },
    close() {
      closing ??= new Promise<void>((resolve) => {
        for (const c of [...open]) {
          open.delete(c);
          c.client.destroy();
          c.upstream.destroy();
        }
        server.close(() => resolve());
      });
      return closing;
    },
  };
}
