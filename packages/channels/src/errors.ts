import { type ErrorCode, isSpurError, SpurError } from '@spur/domain';

/**
 * Failure classes of section 11 adapters. Protocol adapters (WP-402 to WP-407) throw a
 * `ChannelFailure` with one of these when the protocol library reports a failure that Node's
 * error codes do not name, for example an FTP 530 reply or an SFTP host key mismatch.
 */
export const CHANNEL_FAILURE_KINDS = [
  'auth',
  'host-key',
  'certificate',
  'dns',
  'connect',
  'tls',
  'timeout',
  'reset',
  'rejected',
  'destination',
] as const;
export type ChannelFailureKind = (typeof CHANNEL_FAILURE_KINDS)[number];

/** A classified protocol failure. Its message is replaced by a safe one in `toChannelError`. */
export class ChannelFailure extends Error {
  override readonly name = 'ChannelFailure';
  readonly kind: ChannelFailureKind;

  constructor(kind: ChannelFailureKind, message: string = kind) {
    super(message);
    this.kind = kind;
  }
}

const KIND_CODE: Record<ChannelFailureKind, ErrorCode> = {
  auth: 'CHANNEL_AUTH',
  'host-key': 'CHANNEL_AUTH',
  certificate: 'CHANNEL_AUTH',
  dns: 'CHANNEL_UNREACHABLE',
  connect: 'CHANNEL_UNREACHABLE',
  tls: 'CHANNEL_UNREACHABLE',
  timeout: 'CHANNEL_UNREACHABLE',
  reset: 'CHANNEL_UNREACHABLE',
  rejected: 'CHANNEL_REJECTED',
  // REQ-SEC-012: a refused destination looks like any other unreachable host (CR-038 open point 4).
  destination: 'CHANNEL_UNREACHABLE',
};

// Fixed messages: never the library's text, which can carry hostnames with credentials or
// payload (REQ-CON-004, REQ-CON-008).
const KIND_MESSAGE: Record<ChannelFailureKind, string> = {
  auth: 'The remote refused the credentials',
  'host-key': 'The remote host key is unknown or does not match the pinned key',
  certificate: 'The remote certificate failed validation',
  dns: 'The remote host name could not be resolved',
  connect: 'The remote host could not be reached',
  tls: 'The TLS handshake with the remote failed',
  timeout: 'The remote did not answer in time',
  reset: 'The remote closed the connection',
  rejected: 'The remote refused the file',
  destination: 'The remote host is not an allowed destination',
};

/** Node and OpenSSL error codes by failure class. */
const ERRNO_KIND: Record<string, ChannelFailureKind> = {
  ENOTFOUND: 'dns',
  EAI_AGAIN: 'dns',
  EAI_NONAME: 'dns',
  EAI_FAIL: 'dns',
  ECONNREFUSED: 'connect',
  EHOSTUNREACH: 'connect',
  ENETUNREACH: 'connect',
  EHOSTDOWN: 'connect',
  EADDRNOTAVAIL: 'connect',
  ETIMEDOUT: 'timeout',
  ESOCKETTIMEDOUT: 'timeout',
  ECONNRESET: 'reset',
  ECONNABORTED: 'reset',
  EPIPE: 'reset',
  EPROTO: 'tls',
  ERR_SSL_WRONG_VERSION_NUMBER: 'tls',
  ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE: 'tls',
  ERR_TLS_HANDSHAKE_TIMEOUT: 'tls',
  CERT_HAS_EXPIRED: 'certificate',
  CERT_NOT_YET_VALID: 'certificate',
  CERT_UNTRUSTED: 'certificate',
  CERT_REVOKED: 'certificate',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'certificate',
  SELF_SIGNED_CERT_IN_CHAIN: 'certificate',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'certificate',
  UNABLE_TO_GET_ISSUER_CERT: 'certificate',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'certificate',
  ERR_TLS_CERT_ALTNAME_INVALID: 'certificate',
};

function classify(error: unknown): ChannelFailureKind | undefined {
  if (error instanceof ChannelFailure) return error.kind;
  if (!(error instanceof Error)) return undefined;
  if (error.name === 'TimeoutError') return 'timeout';
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && Object.hasOwn(ERRNO_KIND, code)) return ERRNO_KIND[code];
  if (typeof code === 'string' && code.startsWith('ERR_SSL_')) return 'tls';
  return undefined;
}

/**
 * Maps a protocol failure to a catalogue `SpurError` (REQ-CON-004): authentication refused,
 * unknown host key or bad certificate to CHANNEL_AUTH; DNS, connect, TLS handshake, timeout
 * and reset to CHANNEL_UNREACHABLE; the remote refusing the file to CHANNEL_REJECTED; anything
 * else to INTERNAL. A SpurError passes through unchanged. Messages are fixed and safe.
 */
export function toChannelError(error: unknown): SpurError {
  if (isSpurError(error)) return error;
  const kind = classify(error);
  if (kind === undefined) {
    return new SpurError('INTERNAL', 'The channel failed unexpectedly', {
      details: { errorName: error instanceof Error ? error.name : typeof error },
    });
  }
  const mapped = new SpurError(KIND_CODE[kind], KIND_MESSAGE[kind], { details: { failure: kind } });
  if (error instanceof ChannelFailure) origins.set(mapped, error);
  return mapped;
}

/**
 * The classified failure a catalogue error was made from, kept out of the error itself so it
 * never reaches a client or a serialised error; a structured log line reads it, such as the
 * reason code of a destination refusal (WP-414).
 */
const origins = new WeakMap<SpurError, ChannelFailure>();

/** The ChannelFailure itself, or the one `toChannelError` turned into this error. */
export function channelFailureOf(error: unknown): ChannelFailure | undefined {
  if (error instanceof ChannelFailure) return error;
  return isSpurError(error) ? origins.get(error) : undefined;
}
