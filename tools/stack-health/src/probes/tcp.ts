import { connect } from 'node:net';
import type { Probe } from '../runner.ts';

const MAX_BANNER_BYTES = 4096;

/** Connects and resolves with the first line the server sends (its greeting banner). */
export function readBanner(host: string, port: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const socket = connect({ host, port });
    let buffer = '';
    const finish = (err: Error | null, line?: string): void => {
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      if (err) reject(err);
      else resolve(line ?? '');
    };
    const onAbort = (): void => finish(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end >= 0) finish(null, buffer.slice(0, end).replace(/\r$/, ''));
      else if (buffer.length > MAX_BANNER_BYTES) finish(new Error('banner too long'));
    });
    socket.on('error', (err) => finish(err));
    socket.on('close', () => finish(new Error('connection closed before a banner line')));
  });
}

/** A probe that passes when the server greets with a line matching `pattern`. */
export function bannerProbe(
  name: string,
  host: string,
  port: number,
  pattern: RegExp,
  label: string,
): Probe {
  return {
    name,
    async check(signal) {
      const line = await readBanner(host, port, signal);
      if (!pattern.test(line)) {
        throw new Error(`unexpected ${label} banner: ${JSON.stringify(line.slice(0, 80))}`);
      }
    },
  };
}

export const SMTP_BANNER = /^220[ -]/;
export const IMAP_BANNER = /^\* OK\b/;
export const SSH_BANNER = /^SSH-2\.0-/;
export const FTP_BANNER = /^220[ -]/;
