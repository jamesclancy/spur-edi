import { z } from 'zod';
import { commonOutboundShape, inboundSettingsSchema } from '../common-settings.ts';
import type { SecretField } from '../types.ts';

// Settings of the `ftp` and `ftps` channel types (section 11, WP-404). Passive mode is always
// used; active mode is not offered. Both types share the base fields; `ftps` adds TLS.

export const FTP_DEFAULT_PORT = 21;
export const FTPS_IMPLICIT_DEFAULT_PORT = 990;
export const FTP_DEFAULT_TIMEOUT_MS = 30_000;

/** TLS versions a channel may require. Nothing below TLS 1.2 is accepted (REQ-SEC-004). */
export const FTPS_TLS_VERSIONS = ['TLSv1.2', 'TLSv1.3'] as const;
export type FtpsTlsVersion = (typeof FTPS_TLS_VERSIONS)[number];

export const FTP_SECRET_FIELDS: readonly SecretField[] = [
  { name: 'password', required: true, description: 'Password of the FTP account' },
];

const remotePath = z.string().min(1).max(1024);

const PEM_CERTIFICATE =
  /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/;

/** SHA-256 certificate fingerprint: 64 hex digits, colon-separated pairs or plain. */
const FINGERPRINT = /^(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$|^[0-9A-Fa-f]{64}$/;

const baseShape = {
  host: z.string().min(1).max(253),
  /** Control port; defaults to 21, or 990 for implicit TLS. */
  port: z.number().int().min(1).max(65_535).optional(),
  username: z.string().min(1).max(256),
  /** Limit for connecting and for each command or transfer without progress. */
  timeoutMs: z.number().int().min(1_000).max(300_000).default(FTP_DEFAULT_TIMEOUT_MS),
};

const tlsShape = {
  tlsMode: z.enum(['explicit', 'implicit']),
  minTlsVersion: z
    .enum(FTPS_TLS_VERSIONS, {
      error: 'minTlsVersion must be TLSv1.2 or TLSv1.3 (REQ-SEC-004)',
    })
    .default('TLSv1.2'),
  /** PEM CA certificate (a public value) trusted instead of the system roots. */
  caCertificate: z
    .string()
    .max(65_536)
    .regex(PEM_CERTIFICATE, 'caCertificate must be a PEM certificate')
    .optional(),
  /** SHA-256 fingerprints; when set, the leaf certificate must match one (REQ-CH-006). */
  certificateFingerprints: z
    .array(z.string().regex(FINGERPRINT, 'Expected a SHA-256 fingerprint'))
    .min(1)
    .max(10)
    .optional(),
};

const inboundShape = { ...baseShape, inboundPath: remotePath };
const outboundShape = {
  ...commonOutboundShape,
  ...baseShape,
  outboundPath: remotePath,
  /** Upload to a temporary name, then RNFR/RNTO to the final name (REQ-CH-001). */
  supportsRename: z.boolean().default(true),
};

export const ftpInboundSettingsSchema = inboundSettingsSchema(inboundShape);
export const ftpOutboundSettingsSchema = z.strictObject(outboundShape);
export const ftpsInboundSettingsSchema = inboundSettingsSchema({ ...inboundShape, ...tlsShape });
export const ftpsOutboundSettingsSchema = z.strictObject({ ...outboundShape, ...tlsShape });

export type FtpInboundSettings = z.infer<typeof ftpInboundSettingsSchema>;
export type FtpOutboundSettings = z.infer<typeof ftpOutboundSettingsSchema>;
export type FtpsInboundSettings = z.infer<typeof ftpsInboundSettingsSchema>;
export type FtpsOutboundSettings = z.infer<typeof ftpsOutboundSettingsSchema>;

/** The connection fields of any `ftp` or `ftps` settings, after parsing. */
export interface FtpConnectionSettings {
  host: string;
  port?: number | undefined;
  username: string;
  timeoutMs: number;
  tlsMode?: 'explicit' | 'implicit' | undefined;
  minTlsVersion?: FtpsTlsVersion | undefined;
  caCertificate?: string | undefined;
  certificateFingerprints?: string[] | undefined;
}

/** The control port: the configured one, else 990 for implicit TLS, else 21. */
export function controlPort(s: FtpConnectionSettings): number {
  if (s.port !== undefined) return s.port;
  return s.tlsMode === 'implicit' ? FTPS_IMPLICIT_DEFAULT_PORT : FTP_DEFAULT_PORT;
}

/** Fingerprint in one comparable form: lower-case hex without separators. */
export const normalizeFingerprint = (fingerprint: string): string =>
  fingerprint.replaceAll(':', '').toLowerCase();
