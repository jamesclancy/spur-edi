import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { CHANNEL_FAILURE_KINDS, ChannelFailure, toChannelError } from '../src/errors.ts';

const errno = (code: string, message = `${code} user:pa55@host.example:21`) =>
  Object.assign(new Error(message), { code });

const timeoutError = Object.assign(new Error('The operation was aborted due to timeout'), {
  name: 'TimeoutError',
});

describe('toChannelError', () => {
  const cases: [string, unknown, string][] = [
    ['authentication refused', new ChannelFailure('auth', '530 Login incorrect'), 'CHANNEL_AUTH'],
    ['unknown host key', new ChannelFailure('host-key'), 'CHANNEL_AUTH'],
    ['certificate class', new ChannelFailure('certificate'), 'CHANNEL_AUTH'],
    ['expired certificate', errno('CERT_HAS_EXPIRED'), 'CHANNEL_AUTH'],
    ['self-signed certificate', errno('DEPTH_ZERO_SELF_SIGNED_CERT'), 'CHANNEL_AUTH'],
    ['certificate name mismatch', errno('ERR_TLS_CERT_ALTNAME_INVALID'), 'CHANNEL_AUTH'],
    ['DNS failure', errno('ENOTFOUND'), 'CHANNEL_UNREACHABLE'],
    ['DNS retry', errno('EAI_AGAIN'), 'CHANNEL_UNREACHABLE'],
    ['DNS class', new ChannelFailure('dns'), 'CHANNEL_UNREACHABLE'],
    ['connect refused', errno('ECONNREFUSED'), 'CHANNEL_UNREACHABLE'],
    ['host unreachable', errno('EHOSTUNREACH'), 'CHANNEL_UNREACHABLE'],
    ['connect class', new ChannelFailure('connect'), 'CHANNEL_UNREACHABLE'],
    ['TLS handshake', errno('EPROTO'), 'CHANNEL_UNREACHABLE'],
    [
      'TLS OpenSSL code',
      errno('ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC'),
      'CHANNEL_UNREACHABLE',
    ],
    ['TLS class', new ChannelFailure('tls'), 'CHANNEL_UNREACHABLE'],
    ['socket timeout', errno('ETIMEDOUT'), 'CHANNEL_UNREACHABLE'],
    ['abort timeout', timeoutError, 'CHANNEL_UNREACHABLE'],
    ['timeout class', new ChannelFailure('timeout'), 'CHANNEL_UNREACHABLE'],
    ['connection reset', errno('ECONNRESET'), 'CHANNEL_UNREACHABLE'],
    ['broken pipe', errno('EPIPE'), 'CHANNEL_UNREACHABLE'],
    ['reset class', new ChannelFailure('reset'), 'CHANNEL_UNREACHABLE'],
    [
      'refused destination (CR-038 REQ-SEC-012)',
      new ChannelFailure('destination', 'host.example pa55'),
      'CHANNEL_UNREACHABLE',
    ],
    [
      'remote refused the file',
      new ChannelFailure('rejected', '553 not allowed'),
      'CHANNEL_REJECTED',
    ],
    ['unknown errno', errno('EWHATEVER'), 'INTERNAL'],
    ['plain error', new Error('boom pa55'), 'INTERNAL'],
    ['non-error value', 'boom', 'INTERNAL'],
  ];

  it.each(cases)('REQ-CON-004 maps %s to its catalogue code', (_label, input, code) => {
    const error = toChannelError(input);
    expect(error).toBeInstanceOf(SpurError);
    expect(error.code).toBe(code);
    expect(error.message).not.toMatch(/pa55|host\.example|530|553/);
    expect(JSON.stringify(error.toJSON())).not.toMatch(/pa55|host\.example/);
  });

  it('REQ-CON-004 covers every failure class', () => {
    const covered = new Set(
      cases.map(([, input]) => (input instanceof ChannelFailure ? input.kind : undefined)),
    );
    for (const kind of CHANNEL_FAILURE_KINDS) expect(covered.has(kind)).toBe(true);
  });

  it('REQ-CON-004 passes a SpurError through unchanged', () => {
    const original = new SpurError('CONFIG_INVALID', 'bad');
    expect(toChannelError(original)).toBe(original);
  });
});
