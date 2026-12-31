import { z } from 'zod';
import { commonOutboundShape, inboundSettingsSchema } from '../common-settings.ts';
import type { SecretField } from '../types.ts';

// Section 11 `sftp` row, REQ-CH-006: the server host key is pinned in the settings. Secrets
// (password, private key, passphrase) are SecretStore fields, never settings (REQ-CH-004).

/**
 * A pinned host key fingerprint: SHA-256, base64 without padding, as OpenSSH prints it
 * (`ssh-keygen -lf`), with or without the `SHA256:` prefix.
 */
export const hostKeyFingerprintSchema = z
  .string()
  .regex(/^(?:SHA256:)?[A-Za-z0-9+/]{43}=?$/, 'Expected an OpenSSH SHA256 fingerprint');

export const SFTP_DEFAULTS = {
  port: 22,
  connectTimeoutMs: 20_000,
  operationTimeoutMs: 60_000,
  supportsRename: true,
} as const;

const remotePath = z.string().min(1).max(1024);

/** Connection fields both directions share. */
export const sftpConnectionShape = {
  host: z
    .string()
    .min(1)
    .max(255)
    .describe(
      'Host name or IP address of the partner SFTP server. A destination inside the deployment is refused (REQ-CH-013).',
    ),
  port: z
    .number()
    .int()
    .min(1)
    .max(65_535)
    .default(SFTP_DEFAULTS.port)
    .describe('TCP port of the SFTP server. Default 22.'),
  username: z.string().min(1).max(255).describe('User name Spur signs in with.'),
  /** One or more pinned host key fingerprints; required (REQ-CH-006). */
  hostKeys: z
    .array(
      hostKeyFingerprintSchema.describe(
        'SHA-256 fingerprint as ssh-keygen -lf prints it, with or without the SHA256: prefix.',
      ),
    )
    .min(1)
    .max(16)
    .describe(
      'Pinned fingerprints of the server host key, 1 to 16. A server presenting any other key fails with CHANNEL_AUTH (REQ-CH-006).',
    ),
  /** Limit for TCP connect, SSH handshake and authentication. */
  connectTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(300_000)
    .default(SFTP_DEFAULTS.connectTimeoutMs)
    .describe(
      'Milliseconds allowed for the TCP connection, SSH handshake and sign-in. Default 20000.',
    ),
  /** Limit for one SFTP operation, or for a transfer to make no progress. */
  operationTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(900_000)
    .default(SFTP_DEFAULTS.operationTimeoutMs)
    .describe(
      'Milliseconds allowed for one SFTP operation, or for a transfer to make no progress. Default 60000.',
    ),
};

export interface SftpConnectionSettings {
  host: string;
  port: number;
  username: string;
  hostKeys: string[];
  connectTimeoutMs: number;
  operationTimeoutMs: number;
}

/** Inbound `sftp`: the connection, the polled folder (non-recursive) and the common fields. */
export const sftpInboundSettingsSchema = inboundSettingsSchema({
  ...sftpConnectionShape,
  inboundPath: remotePath.describe('Remote folder the poll lists. Subfolders are not read.'),
});
export type SftpInboundSettings = z.infer<typeof sftpInboundSettingsSchema>;

/** Outbound `sftp`: the connection, the target folder and upload-then-rename (REQ-CH-001). */
export const sftpOutboundSettingsSchema = z.strictObject({
  ...commonOutboundShape,
  ...sftpConnectionShape,
  outboundPath: remotePath.describe('Remote folder outbound files are uploaded to.'),
  supportsRename: z
    .boolean()
    .default(SFTP_DEFAULTS.supportsRename)
    .describe(
      'Upload to a temporary name, then rename to the final name (REQ-CH-001). Turn off for a server that refuses renames. Default on.',
    ),
});
export type SftpOutboundSettings = z.infer<typeof sftpOutboundSettingsSchema>;

/** Secret fields: `password`, or `privateKey` with an optional `passphrase`; one is required. */
export const SFTP_SECRET_FIELDS: readonly SecretField[] = [
  { name: 'password', required: false, description: 'Password (or use privateKey)' },
  { name: 'privateKey', required: false, description: 'OpenSSH private key (or use password)' },
  { name: 'passphrase', required: false, description: 'Passphrase of the private key' },
];
