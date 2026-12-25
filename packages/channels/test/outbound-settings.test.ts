import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { commonOutboundShape, parseCommonOutboundSettings } from '../src/common-settings.ts';
import {
  type ChannelRegistry,
  createChannelRegistry,
  registerAs2Channel,
  registerFtpChannels,
  registerHttpChannels,
  registerLocaldirChannel,
  registerMailChannels,
  registerS3Channel,
  registerSftpChannel,
} from '../src/index.ts';
import { OFF } from './helpers.ts';

const unused = (): never => {
  throw new Error('never runs in a settings test');
};

/** Every channel type packages/channels provides, for settings checks only. */
function allChannels(): ChannelRegistry {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerHttpChannels(registry, {
    clock: { now: () => new Date(0) },
    destinations: { enforce: false, allowedNetworks: [] },
  });
  registerLocaldirChannel(registry);
  registerS3Channel(registry, { clientFactory: unused });
  registerSftpChannel(registry, OFF);
  registerFtpChannels(registry, OFF);
  registerAs2Channel(registry, { transport: unused as never, resolveObjectKey: unused });
  registerMailChannels(registry, {
    ...OFF,
    imap: { connect: unused },
    pop3: { connect: unused },
    sesIn: { inbox: { bucket: 'unused', region: 'unused', clientFactory: unused } },
  });
  return registry;
}

const hostKeys = [`SHA256:${'a'.repeat(43)}`];
const as2 = { localProfileId: `p-${'1'.repeat(17)}`, partnerProfileId: `p-${'2'.repeat(17)}` };

/** Valid existing settings of every outbound type. */
const OUTBOUND: Record<string, Record<string, unknown>> = {
  'http-out': { url: 'https://partner.example/edi' },
  localdir: { folder: '/tmp/out' },
  s3: { bucket: 'spur-out', keyPrefix: 'out/' },
  sftp: { host: 'sftp.example', username: 'u', hostKeys, outboundPath: '/in' },
  ftp: { host: 'ftp.example', username: 'u', outboundPath: '/in' },
  ftps: { host: 'ftp.example', username: 'u', outboundPath: '/in', tlsMode: 'explicit' },
  as2: { connectorId: `c-${'0'.repeat(17)}`, ...as2 },
  smtp: { host: 'smtp.example', from: 'spur@acme.example', to: ['edi@partner.example'] },
};

/** Valid existing settings of every inbound type. */
const INBOUND: Record<string, Record<string, unknown>> = {
  'http-in': { auth: 'apiKey' },
  localdir: { folder: '/tmp/in' },
  s3: { bucket: 'spur-in' },
  sftp: { host: 'sftp.example', username: 'u', hostKeys, inboundPath: '/out' },
  ftp: { host: 'ftp.example', username: 'u', inboundPath: '/out' },
  ftps: { host: 'ftp.example', username: 'u', inboundPath: '/out', tlsMode: 'implicit' },
  as2: { agreementId: `a-${'0'.repeat(17)}`, serverId: `s-${'0'.repeat(17)}`, ...as2 },
  imap: { host: 'imap.example' },
  pop3: { host: 'pop3.example' },
  'ses-in': { inboxPrefix: 'mail/' },
};

const hook = { filenameHook: { mapping: 'ORD_NAME' } };

function catchError(fn: () => unknown): SpurError {
  try {
    fn();
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('filenameHook on outbound channels (AC2)', () => {
  const registry = allChannels();
  const directions = (d: 'in' | 'out') =>
    registry
      .types()
      .filter((t) => t.directions.includes(d))
      .map((t) => t.type);

  it('CR-030 REQ-CH-001 the fixtures cover every registered type of each direction', () => {
    expect(directions('out')).toEqual(Object.keys(OUTBOUND).sort());
    expect(directions('in')).toEqual(Object.keys(INBOUND).sort());
  });

  it.each(Object.entries(OUTBOUND))(
    'CR-030 REQ-CH-001 outbound %s accepts filenameHook and its existing settings',
    (type, settings) => {
      expect(registry.parseSettings(type, 'out', settings)).not.toHaveProperty('filenameHook');
      expect(registry.parseSettings(type, 'out', { ...settings, ...hook })).toMatchObject(hook);
    },
  );

  it.each(Object.entries(OUTBOUND))(
    'CR-030 REQ-CH-001 outbound %s refuses a malformed filenameHook',
    (type, settings) => {
      for (const filenameHook of [{}, { mapping: '' }, 'ORD_NAME', { mapping: 'A', x: 1 }]) {
        const error = catchError(() =>
          registry.parseSettings(type, 'out', { ...settings, filenameHook }),
        );
        expect(error.code).toBe('CONFIG_INVALID');
        expect(JSON.stringify(error.details)).toContain('filenameHook');
      }
    },
  );

  it.each(Object.entries(INBOUND))(
    'CR-030 REQ-CH-001 inbound %s refuses filenameHook with CONFIG_INVALID',
    (type, settings) => {
      expect(() => registry.parseSettings(type, 'in', settings)).not.toThrow();
      const error = catchError(() => registry.parseSettings(type, 'in', { ...settings, ...hook }));
      expect(error.code).toBe('CONFIG_INVALID');
      expect(JSON.stringify(error.details)).toContain('filenameHook');
    },
  );

  it('CR-030 parseCommonOutboundSettings reads the hook and fails with CONFIG_INVALID', () => {
    expect(Object.keys(commonOutboundShape)).toEqual(['filenameHook']);
    expect(parseCommonOutboundSettings({ ...OUTBOUND.s3, ...hook })).toEqual(hook);
    expect(parseCommonOutboundSettings(OUTBOUND.s3)).toEqual({});
    expect(catchError(() => parseCommonOutboundSettings({ filenameHook: {} })).code).toBe(
      'CONFIG_INVALID',
    );
  });
});
