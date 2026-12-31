import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { PLACEHOLDER_SECRET, placeholderSecrets } from '../src/placeholder-secrets.ts';

// WP-838b: the SecretStore of the synchronous translate and the route dry run (P8-F01).

describe('WP-838b placeholderSecrets', () => {
  it('REQ-CH-004 WP-838b AC4 every reference reads as the placeholder, fit for an envelope', async () => {
    for (const ref of ['partner/unb', 'tenant/any', '']) {
      expect(await placeholderSecrets.get(ref)).toEqual({ password: PLACEHOLDER_SECRET });
    }
    // UNB S005 0022 and UNG 0058 are an..14 in every syntax level from UNOA up.
    expect(PLACEHOLDER_SECRET).toMatch(/^[A-Z]{1,14}$/);
  });

  it('REQ-CH-004 WP-838b AC4 writes and deletes refuse', async () => {
    for (const write of [
      () => placeholderSecrets.put('partner/unb', { password: 'x' }),
      () => placeholderSecrets.delete('partner/unb'),
    ]) {
      const error = await write().catch((e: unknown) => e);
      expect(isSpurError(error) && error.code).toBe('INTERNAL');
    }
  });
});
