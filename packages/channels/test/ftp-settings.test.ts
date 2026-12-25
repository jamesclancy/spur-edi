import { createChannelSettingsRegistry, isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  controlPort,
  createFtpChannelAdapters,
  normalizeFingerprint,
  registerFtpChannels,
} from '../src/ftp/index.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { validateSecretInput } from '../src/secrets.ts';
import { OFF } from './helpers.ts';

const registry = () => {
  const settingsRegistry = createChannelSettingsRegistry();
  const channels = createChannelRegistry(settingsRegistry);
  registerFtpChannels(channels, OFF);
  return { channels, settingsRegistry };
};

const ftpsIn = {
  host: 'ftp.example.com',
  username: 'spur',
  inboundPath: '/in',
  tlsMode: 'explicit',
};
const ftpsOut = {
  host: 'ftp.example.com',
  username: 'spur',
  outboundPath: '/out',
  tlsMode: 'implicit',
};

function configError(fn: () => unknown): { code: string } {
  try {
    fn();
  } catch (error) {
    if (isSpurError(error)) return { code: error.code };
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('ftp and ftps settings (WP-404)', () => {
  it('REQ-CH-001 registers ftp and ftps for both directions with a password secret field', () => {
    const { channels, settingsRegistry } = registry();
    expect(channels.types()).toEqual([
      { type: 'ftp', directions: ['in', 'out'] },
      { type: 'ftps', directions: ['in', 'out'] },
    ]);
    expect(settingsRegistry.types().sort()).toEqual(['ftp', 'ftps']);
    expect(channels.secretFields('ftps')).toEqual([
      expect.objectContaining({ name: 'password', required: true }),
    ]);
    expect(validateSecretInput(channels, 'ftp', { password: 'x' })).toEqual({ password: 'x' });
  });

  it('REQ-CH-002 inbound defaults: common inbound fields, 30 s timeout, no TLS fields on ftp', () => {
    const { channels } = registry();
    const parsed = channels.parseSettings('ftp', 'in', {
      host: 'h',
      username: 'u',
      inboundPath: 'in',
    });
    expect(parsed).toMatchObject({
      postAction: 'leave',
      minAgeSeconds: 60,
      timeoutMs: 30_000,
    });
    expect(
      configError(() => channels.parseSettings('ftp', 'in', { ...parsed, tlsMode: 'explicit' })),
    ).toEqual({ code: 'CONFIG_INVALID' });
  });

  it('REQ-CH-001 outbound defaults supportsRename to true', () => {
    const { channels } = registry();
    expect(
      channels.parseSettings('ftp', 'out', { host: 'h', username: 'u', outboundPath: '/o' }),
    ).toMatchObject({ supportsRename: true, timeoutMs: 30_000 });
  });

  it('REQ-CH-006 ftps requires tlsMode and defaults minTlsVersion to TLSv1.2', () => {
    const { channels } = registry();
    const { tlsMode: _omit, ...noMode } = ftpsIn;
    expect(configError(() => channels.parseSettings('ftps', 'in', noMode))).toEqual({
      code: 'CONFIG_INVALID',
    });
    expect(channels.parseSettings('ftps', 'in', ftpsIn)).toMatchObject({
      tlsMode: 'explicit',
      minTlsVersion: 'TLSv1.2',
    });
    expect(
      channels.parseSettings('ftps', 'out', { ...ftpsOut, minTlsVersion: 'TLSv1.3' }),
    ).toMatchObject({ minTlsVersion: 'TLSv1.3' });
  });

  for (const version of ['TLSv1.1', 'TLSv1', 'SSLv3', 'TLSv1.0']) {
    it(`REQ-SEC-004 minTlsVersion ${version} is rejected with CONFIG_INVALID`, () => {
      const { channels, settingsRegistry } = registry();
      expect(
        configError(() =>
          channels.parseSettings('ftps', 'in', { ...ftpsIn, minTlsVersion: version }),
        ),
      ).toEqual({ code: 'CONFIG_INVALID' });
      expect(
        configError(() =>
          channels.parseSettings('ftps', 'out', { ...ftpsOut, minTlsVersion: version }),
        ),
      ).toEqual({ code: 'CONFIG_INVALID' });
      expect(
        configError(() => settingsRegistry.parse('ftps', { ...ftpsIn, minTlsVersion: version })),
      ).toEqual({ code: 'CONFIG_INVALID' });
    });
  }

  it('REQ-CH-006 accepts a PEM caCertificate and SHA-256 fingerprints in either spelling', () => {
    const { channels } = registry();
    const hex = 'ab'.repeat(32);
    const colon = Array.from({ length: 32 }, () => 'AB').join(':');
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    expect(
      channels.parseSettings('ftps', 'in', {
        ...ftpsIn,
        caCertificate: pem,
        certificateFingerprints: [hex, colon],
      }),
    ).toMatchObject({ caCertificate: pem, certificateFingerprints: [hex, colon] });
    expect(normalizeFingerprint(colon)).toBe(hex);
    for (const bad of [
      { caCertificate: 'not a certificate' },
      { certificateFingerprints: ['abcd'] },
      { certificateFingerprints: [] },
    ]) {
      expect(
        configError(() => channels.parseSettings('ftps', 'in', { ...ftpsIn, ...bad })),
      ).toEqual({ code: 'CONFIG_INVALID' });
    }
  });

  it('REQ-CH-004 a password in settings is rejected; it belongs in the SecretStore', () => {
    const { channels } = registry();
    expect(
      configError(() => channels.parseSettings('ftp', 'in', { ...ftpsIn, password: 'p' })),
    ).toEqual({ code: 'CONFIG_INVALID' });
  });

  it('REQ-CH-005 control port defaults to 21, or 990 for implicit TLS', () => {
    const base = { host: 'h', username: 'u', timeoutMs: 1000 };
    expect(controlPort(base)).toBe(21);
    expect(controlPort({ ...base, tlsMode: 'explicit' })).toBe(21);
    expect(controlPort({ ...base, tlsMode: 'implicit' })).toBe(990);
    expect(controlPort({ ...base, tlsMode: 'implicit', port: 2990 })).toBe(2990);
  });

  it('REQ-CH-001 adapters declare upload-then-rename support', () => {
    const adapters = createFtpChannelAdapters(OFF);
    expect(adapters.ftpOutbound.supportsRename).toBe(true);
    expect(adapters.ftpsOutbound.supportsRename).toBe(true);
    expect(adapters.ftpsInbound.type).toBe('ftps');
  });
});
