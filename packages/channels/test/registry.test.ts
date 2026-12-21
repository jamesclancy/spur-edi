import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createChannelRegistry } from '../src/registry.ts';
import type { AnyInboundAdapter } from '../src/types.ts';
import {
  createFakeInboundAdapter,
  createFakeOutboundAdapter,
  FakeRemote,
} from '../testing/index.ts';

const remote = () => new FakeRemote({ clock: new TestClock() });

function catchError(fn: () => unknown): SpurError {
  try {
    fn();
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('channel registry', () => {
  it('REQ-DB-004 registering an adapter registers its settings schema with the domain registry', () => {
    const settings = createChannelSettingsRegistry();
    const registry = createChannelRegistry(settings);
    registry.registerInbound(createFakeInboundAdapter(remote()));
    expect(settings.types()).toEqual(['fake']);
    expect(settings.parse('fake', { folder: 'in' })).toMatchObject({
      folder: 'in',
      postAction: 'leave',
      minAgeSeconds: 60,
    });
  });

  it('REQ-CON-003 parse rejects settings that break the type schema with CONFIG_INVALID and issue paths', () => {
    const settings = createChannelSettingsRegistry();
    createChannelRegistry(settings).registerInbound(createFakeInboundAdapter(remote()));
    const error = catchError(() => settings.parse('fake', { folder: 'in', maxFilesPerPoll: 0 }));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(error.details)).toContain('maxFilesPerPoll');
    const unknownKey = catchError(() => settings.parse('fake', { folder: 'in', extra: 1 }));
    expect(unknownKey.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(unknownKey.details)).toContain('extra');
    const move = catchError(() => settings.parse('fake', { folder: 'in', postAction: 'move' }));
    expect(JSON.stringify(move.details)).toContain('moveTo');
  });

  it('REQ-DB-006 parse rejects any secret-named key with CONFIG_INVALID and its path', () => {
    const settings = createChannelSettingsRegistry();
    const registry = createChannelRegistry(settings);
    registry.registerInbound(createFakeInboundAdapter(remote()));
    const error = catchError(() => settings.parse('fake', { folder: 'in', password: 'x' }));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(error.details)).toContain('password');
    const direct = catchError(() =>
      registry.parseSettings('fake', 'in', { folder: 'in', apiToken: 'x' }),
    );
    expect(direct.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(direct.details)).toContain('apiToken');
  });

  it('REQ-DB-004 registering a type twice for one direction fails with CONFLICT', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registry.registerInbound(createFakeInboundAdapter(remote()));
    expect(
      catchError(() => registry.registerInbound(createFakeInboundAdapter(remote()))).code,
    ).toBe('CONFLICT');
    registry.registerOutbound(createFakeOutboundAdapter(remote()));
    expect(
      catchError(() => registry.registerOutbound(createFakeOutboundAdapter(remote()))).code,
    ).toBe('CONFLICT');
  });

  it('REQ-DB-004 a type with both directions validates settings of either direction', () => {
    const settings = createChannelSettingsRegistry();
    const registry = createChannelRegistry(settings);
    registry.registerOutbound(createFakeOutboundAdapter(remote()));
    registry.registerInbound(createFakeInboundAdapter(remote()));
    expect(settings.types()).toEqual(['fake']);
    expect(settings.parse('fake', { folder: 'out' })).toBeDefined();
    expect(settings.parse('fake', { folder: 'in', postAction: 'delete' })).toBeDefined();
    expect(registry.parseSettings('fake', 'out', { folder: 'out' })).toEqual({ folder: 'out' });
    expect(
      catchError(() => registry.parseSettings('fake', 'out', { folder: 'o', postAction: 'delete' }))
        .code,
    ).toBe('CONFIG_INVALID');
    expect(catchError(() => registry.parseSettings('fake', 'out', [])).code).toBe('CONFIG_INVALID');
    expect(registry.types()).toEqual([{ type: 'fake', directions: ['in', 'out'] }]);
  });

  it('REQ-CH-004 lists secret fields over both directions and looks adapters up', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    const r = remote();
    const inbound = createFakeInboundAdapter(r);
    registry.registerInbound(inbound);
    registry.registerOutbound({
      ...createFakeOutboundAdapter(r),
      secretFields: [
        { name: 'password', required: false },
        { name: 'privateKey', required: false },
      ],
    });
    expect(registry.secretFields('fake')).toEqual([
      { name: 'password', required: true, description: 'Password of the fake remote' },
      { name: 'privateKey', required: false },
    ]);
    expect(registry.secretFields('nope')).toEqual([]);
    expect(registry.get('fake', 'in')).toBe(inbound);
    expect(registry.inbound('fake')).toBe(inbound);
    expect(registry.outbound('fake')?.type).toBe('fake');
    expect(catchError(() => registry.get('sftp', 'in')).code).toBe('NOT_FOUND');
  });

  it('REQ-CON-003 rejects settings schemas that are not strict objects and bad secret fields', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    const base = createFakeInboundAdapter(remote());
    const loose: AnyInboundAdapter = {
      ...base,
      type: 'loose',
      settings: z.object({ a: z.string() }),
    };
    expect(catchError(() => registry.registerInbound(loose)).code).toBe('CONFIG_INVALID');
    const repeated: AnyInboundAdapter = {
      ...base,
      type: 'repeat',
      secretFields: [
        { name: 'password', required: true },
        { name: 'password', required: false },
      ],
    };
    expect(catchError(() => registry.registerInbound(repeated)).code).toBe('CONFIG_INVALID');
    const badName: AnyInboundAdapter = {
      ...base,
      type: 'bad',
      secretFields: [{ name: '1x', required: true }],
    };
    expect(catchError(() => registry.registerInbound(badName)).code).toBe('CONFIG_INVALID');
  });
});
