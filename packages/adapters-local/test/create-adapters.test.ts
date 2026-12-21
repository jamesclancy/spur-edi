import { describe, expect, it } from 'vitest';
import { createAdapters, MemorySearchIndex, parseAdapterEnv } from '../src/index.ts';

describe('REQ-ARC-002 createAdapters', () => {
  it('REQ-ARC-002 memory returns an instance for every port in this package', async () => {
    const set = createAdapters('memory', {});
    expect(Object.keys(set).sort()).toEqual(
      [
        'blobs',
        'clock',
        'configSnapshots',
        'consumer',
        'mailer',
        'queue',
        'schedules',
        'search',
        'secrets',
        'tokens',
        'tracking',
      ].sort(),
    );
    for (const adapter of Object.values(set)) expect(adapter).toBeTypeOf('object');
    expect(set.consumer).toBe(set.queue);
    expect(set.search).toBeInstanceOf(MemorySearchIndex);
    expect(set.clock.now()).toBeInstanceOf(Date);
  });

  it('REQ-CON-003 memory reads static tokens from the environment', async () => {
    const principal = {
      kind: 'user',
      subject: 'oidc|bob',
      tenantId: '0190a000-0000-7000-8000-00000000000b',
      role: 'admin',
      scopes: [],
    };
    const set = createAdapters('memory', {
      SPUR_STATIC_TOKENS: JSON.stringify({ 'bob-token-0000000001': principal }),
    });
    expect(await set.tokens.verify('bob-token-0000000001')).toEqual(principal);
  });

  it('REQ-CON-003 invalid environment values fail Zod validation with a readable message', () => {
    expect(() => createAdapters('memory', { SPUR_QUEUE_POLL_MS: 'soon' })).toThrow(
      /Invalid adapter environment: SPUR_QUEUE_POLL_MS: /,
    );
    expect(() => createAdapters('memory', { SPUR_PRESIGN_BASE_URL: 'not a url' })).toThrow(
      expect.objectContaining({ name: 'SpurError', code: 'CONFIG_INVALID' }),
    );
    expect(() => parseAdapterEnv({ SPUR_STATIC_TOKENS: '{oops' })).toThrow(
      /SPUR_STATIC_TOKENS: must be a JSON object/,
    );
    expect(() => parseAdapterEnv({ SPUR_STATIC_TOKENS: '{"short":{}}' })).toThrow(
      /SPUR_STATIC_TOKENS/,
    );
    expect(() => createAdapters('cloud' as 'memory', {})).toThrow(/SPUR_RUNTIME must be/);
  });

  it('REQ-ARC-002 local and aws throw SpurError naming each missing adapter', () => {
    expect(() => createAdapters('local', {})).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringMatching(
          /TrackingStore on DynamoDB Local.*SearchIndex for the OpenSearch container.*WP-313/,
        ),
      }),
    );
    expect(() => createAdapters('aws', {})).toThrow(/WP-604/);
  });
});
