import type { Readable, Writable } from 'node:stream';
import { type ConnectionOptions, checkServerIdentity, type PeerCertificate } from 'node:tls';
import { isSpurError, type SpurError } from '@spur/domain';
import { Client, type FTPContext, type FTPResponse, type TransferStrategy } from 'basic-ftp';
// basic-ftp exports its passive-mode strategies but not these parts of them; the data
// connection below reuses them so TLS session reuse on data connections stays basic-ftp's.
import {
  connectForPassiveTransfer,
  parseEpsvResponse,
  parsePasvResponse,
} from 'basic-ftp/dist/transfer.js';
import {
  assertAddressAllowed,
  type ConnectTarget,
  connectEach,
  connectTargets,
  type DestinationOptions,
  type DestinationPolicy,
  tlsServername,
} from '../destination/index.ts';
import { ChannelFailure, toChannelError } from '../errors.ts';
import { throwIfStopped } from '../stop.ts';
import { withTimeout } from '../test-connection.ts';
import type { ChannelLogger, Secrets } from '../types.ts';
import { controlPort, type FtpConnectionSettings, normalizeFingerprint } from './settings.ts';

/** One entry of a remote listing. basic-ftp's `FileInfo` has this shape. */
export interface FtpListEntry {
  name: string;
  size: number;
  modifiedAt?: Date | undefined;
  readonly isFile: boolean;
}

/**
 * The part of basic-ftp's `Client` the channels use. basic-ftp only opens data connections in
 * passive mode (EPSV, then PASV to the control host), which is the only mode section 11 names.
 * Unit tests replace it with a stub.
 */
export interface FtpClient {
  connect(host: string, port: number): Promise<unknown>;
  connectImplicitTLS(host: string, port: number, tls: ConnectionOptions): Promise<unknown>;
  useTLS(tls: ConnectionOptions): Promise<unknown>;
  sendIgnoringError(command: string): Promise<unknown>;
  login(user: string, password: string): Promise<unknown>;
  useDefaultSettings(): Promise<void>;
  list(path: string): Promise<FtpListEntry[]>;
  size(path: string): Promise<number>;
  downloadTo(destination: Writable, path: string): Promise<unknown>;
  uploadFrom(source: Readable, path: string): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  remove(path: string): Promise<unknown>;
  close(): void;
}

/**
 * Makes one client; the policy is for the data connections the client opens itself.
 * `onPasvAddressIgnored` is called when a PASV answer names another address than the control
 * connection's, which the data connection then ignores (WP-716).
 */
export type FtpClientFactory = (
  timeoutMs: number,
  destinations: DestinationPolicy,
  onPasvAddressIgnored?: () => void,
) => FtpClient;

/** The address of the control connection, which passed the policy when it was opened. */
function controlAddress(ftp: FTPContext, policy: DestinationPolicy): string {
  const address = ftp.socket.remoteAddress;
  if (address === undefined) throw new ChannelFailure('reset');
  const plain = address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  assertAddressAllowed(policy, plain);
  return plain;
}

/**
 * Passive mode behind the destination policy (REQ-SEC-012, CR-038 section 1 "FTP data
 * connections"). EPSV first, then PASV, as basic-ftp does; the first that works is kept. The
 * data connection always goes to the address of the control connection, which passed the policy
 * at connect. A PASV answer that names another address, such as the private address a server
 * behind NAT announces, is ignored rather than checked: only its port is used, never a third
 * host (WP-716, Q-914). `onIgnored` is called once per client when that happens.
 */
export function checkedPassiveTransfer(
  policy: DestinationPolicy,
  onIgnored?: () => void,
): TransferStrategy {
  let reported = false;
  const epsv: TransferStrategy = async (ftp) => {
    const res = await ftp.request('EPSV');
    const port = parseEpsvResponse(res.message);
    await connectForPassiveTransfer(controlAddress(ftp, policy), port, ftp);
    return res;
  };
  const pasv: TransferStrategy = async (ftp) => {
    const res = await ftp.request('PASV');
    const named = parsePasvResponse(res.message);
    const control = controlAddress(ftp, policy);
    // SPEC-Q-530, Q-914: the data goes to the control address whatever host PASV names.
    if (named.host !== control && !reported) {
      reported = true;
      onIgnored?.();
    }
    await connectForPassiveTransfer(control, named.port, ftp);
    return res;
  };
  let chosen: TransferStrategy | undefined;
  return async (ftp): Promise<FTPResponse> => {
    if (chosen !== undefined) return chosen(ftp);
    let last: unknown;
    for (const strategy of [epsv, pasv]) {
      try {
        const res = await strategy(ftp);
        chosen = strategy;
        return res;
      } catch (error) {
        // A refusal (DestinationRefused is a ChannelFailure) ends the transfer; any other
        // failure tries the next mode.
        if (error instanceof ChannelFailure) throw error;
        last = error;
      }
    }
    throw last;
  };
}

/** Real clients: basic-ftp with the channel's timeout and the checked passive mode. */
export const basicFtpClientFactory: FtpClientFactory = (timeoutMs, destinations, onIgnored) => {
  const client = new Client(timeoutMs);
  client.prepareTransfer = checkedPassiveTransfer(destinations, onIgnored);
  return client;
};

/** What opening a session needs: the client factory and the destination policy. */
export interface FtpSessionDeps extends DestinationOptions {
  clientFactory: FtpClientFactory;
  /** The channel whose log gets `ftp.pasv_address_ignored`; absent when no logger is known. */
  log?: { channelId: string; logger: ChannelLogger } | undefined;
}

/**
 * The deps of one operation of a channel, so an ignored PASV address is logged with the
 * channel id only: no address, host or port (REQ-CON-008).
 */
export function withPasvLog(
  deps: FtpSessionDeps,
  log: { channelId: string; logger: ChannelLogger } | undefined,
): FtpSessionDeps {
  return log === undefined ? deps : { ...deps, log };
}

function pasvIgnoredLogger(deps: FtpSessionDeps): (() => void) | undefined {
  const { log } = deps;
  if (log === undefined) return undefined;
  return () => log.logger.info('ftp.pasv_address_ignored', { channelId: log.channelId });
}

/** Node error code given to a certificate that passed chain validation but matches no pin. */
export const CERT_PIN_MISMATCH = 'ERR_SPUR_CERT_PIN_MISMATCH';

/**
 * TLS options for `ftps` (REQ-CH-006, REQ-SEC-004): chain validation against the system roots
 * or `caCertificate`, the standard host name check, then the pin check when fingerprints are
 * set. basic-ftp reuses these options for every data connection, so the pin applies there too.
 */
export function ftpsTlsOptions(
  s: FtpConnectionSettings,
  target: ConnectTarget = { host: s.host, servername: tlsServername(s.host) },
): ConnectionOptions {
  const pins = s.certificateFingerprints?.map(normalizeFingerprint);
  // `host` is where the socket goes (the checked address under an enforced policy);
  // `servername` keeps SNI and the certificate check on the configured name (REQ-CH-006).
  const servername = target.servername;
  return {
    host: target.host,
    ...(servername === undefined ? {} : { servername }),
    rejectUnauthorized: true,
    minVersion: s.minTlsVersion ?? 'TLSv1.2',
    ...(s.caCertificate === undefined ? {} : { ca: s.caCertificate }),
    checkServerIdentity(hostname: string, cert: PeerCertificate): Error | undefined {
      const error = checkServerIdentity(hostname, cert);
      if (error !== undefined) return error;
      if (pins === undefined || pins.includes(normalizeFingerprint(cert.fingerprint256))) {
        return undefined;
      }
      return Object.assign(new Error('Certificate fingerprint matches no pin'), {
        code: CERT_PIN_MISMATCH,
      });
    },
  };
}

/** The step of a session a failure happened in; FTP replies mean different things per step. */
export type FtpStep = 'connect' | 'tls' | 'login' | 'command';

const TIMEOUT_MESSAGE = /\bTimeout\b/;
// basic-ftp reports a control connection the server closed in one of three ways: FIN seen,
// socket error, or a close with neither (the last one was unclassified, so INTERNAL). Its own
// passive mode also wraps the last failure, a socket reset among them, in an error with only a
// message (WP-716), so the Node reset codes are matched in the message too.
const RESET_MESSAGE =
  /Server sent FIN packet unexpectedly|Socket closed due to transmission error|Server closed connection unexpectedly|\b(?:ECONNRESET|ECONNABORTED|EPIPE)\b/;

function classify(error: unknown, step: FtpStep): ChannelFailure | undefined {
  if (error instanceof ChannelFailure || !(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  if (code === CERT_PIN_MISMATCH) return new ChannelFailure('certificate');
  if (typeof code === 'number') {
    // An FTP reply (basic-ftp FTPError): 530 is "not logged in" in every step.
    if (code === 530 || step === 'login') return new ChannelFailure('auth');
    if (step === 'tls') return new ChannelFailure('tls');
    if (code === 421 || step === 'connect') return new ChannelFailure('connect');
    return new ChannelFailure('rejected');
  }
  // Node and OpenSSL codes are classified by toChannelError. basic-ftp reports its own timeouts
  // and closed sockets without a code (or with "0"), so those are told apart by message.
  if (typeof code === 'string' && code !== '0') return undefined;
  if (TIMEOUT_MESSAGE.test(error.message)) return new ChannelFailure('timeout');
  if (RESET_MESSAGE.test(error.message)) return new ChannelFailure('reset');
  return undefined;
}

/**
 * Maps an FTP failure to a catalogue error (REQ-CH-005, REQ-CON-004): refused login and bad
 * or unpinned certificates to CHANNEL_AUTH; DNS, connect, TLS, timeout and reset to
 * CHANNEL_UNREACHABLE; a refused command, such as STOR in a read-only folder, to
 * CHANNEL_REJECTED. Messages are the fixed safe ones of `toChannelError`.
 */
export function toFtpChannelError(error: unknown, step: FtpStep = 'command'): SpurError {
  if (isSpurError(error)) return error;
  return toChannelError(classify(error, step) ?? error);
}

/** Runs one remote command, mapping its failure. */
export async function ftpCommand<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toFtpChannelError(error, 'command');
  }
}

/**
 * A failure of the connect step that may move on to the next address: the address refused the
 * connection or could not be reached, it timed out, or it greeted with an error. All of these
 * come before AUTH TLS and the login.
 */
const connectStepMovesOn = (error: unknown): boolean => {
  const failure = (error as SpurError).details?.failure;
  return failure === 'connect' || failure === 'timeout';
};

/**
 * Opens a logged-in session: connect (TLS first for implicit), `AUTH TLS` for explicit, log
 * in, then binary mode and, under TLS, `PBSZ 0` and `PROT P` so data connections are TLS too.
 * The caller closes the client. Failures are catalogue errors. An abort of `signal` while the
 * session opens closes the client. The host is resolved and checked against the destination
 * policy first, and the control connection goes to the checked addresses in order: the next
 * one only when the connect step fails, within `timeoutMs` in all (REQ-SEC-012, WP-414).
 */
export async function openFtpSession(
  s: FtpConnectionSettings,
  secrets: Secrets,
  deps: FtpSessionDeps,
  signal?: AbortSignal,
): Promise<FtpClient> {
  if (signal !== undefined) throwIfStopped(signal);
  const targets = await connectTargets(deps, s.host);
  if (signal !== undefined) throwIfStopped(signal);
  let client: FtpClient | undefined;
  const onAbort = (): void => client?.close();
  signal?.addEventListener('abort', onAbort, { once: true });
  const port = controlPort(s);
  try {
    const target = await connectEach(
      targets,
      s.timeoutMs,
      async (next, remainingMs) => {
        const onIgnored = pasvIgnoredLogger(deps);
        const attempt =
          onIgnored === undefined
            ? deps.clientFactory(s.timeoutMs, deps.destinations)
            : deps.clientFactory(s.timeoutMs, deps.destinations, onIgnored);
        client = attempt;
        try {
          // SPEC-Q-102 (answered, option 2): implicit TLS is proven by stubbed-client unit tests in v1.
          const connecting =
            s.tlsMode === 'implicit'
              ? attempt.connectImplicitTLS(next.host, port, ftpsTlsOptions(s, next))
              : attempt.connect(next.host, port);
          // A later address gets only what is left of the timeout.
          await (remainingMs < s.timeoutMs ? withTimeout(connecting, remainingMs) : connecting);
          return next;
        } catch (error) {
          attempt.close();
          throw toFtpChannelError(error, 'connect');
        }
      },
      { movesOn: connectStepMovesOn, ...(signal === undefined ? {} : { signal }) },
    );
    return await login(client as FtpClient, s, secrets, target);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The steps after the connect: `AUTH TLS` for explicit, login, then binary mode. */
async function login(
  client: FtpClient,
  s: FtpConnectionSettings,
  secrets: Secrets,
  target: ConnectTarget,
): Promise<FtpClient> {
  let step: FtpStep = 'command';
  try {
    if (s.tlsMode === 'explicit') {
      step = 'tls';
      await client.useTLS(ftpsTlsOptions(s, target));
    }
    step = 'command';
    await client.sendIgnoringError('OPTS UTF8 ON');
    step = 'login';
    await client.login(s.username, secrets.password ?? '');
    step = 'command';
    await client.useDefaultSettings();
    return client;
  } catch (error) {
    client.close();
    throw toFtpChannelError(error, step);
  }
}

/** Opens a session, runs `work` and always closes the session. */
export async function withFtpSession<T>(
  s: FtpConnectionSettings,
  secrets: Secrets,
  deps: FtpSessionDeps,
  work: (client: FtpClient) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const client = await openFtpSession(s, secrets, deps, signal);
  try {
    return await ftpCommand(() => work(client));
  } finally {
    client.close();
  }
}

/** Joins a remote folder and a name with exactly one `/`. */
export function remoteJoin(folder: string, name: string): string {
  return folder.endsWith('/') ? `${folder}${name}` : `${folder}/${name}`;
}
