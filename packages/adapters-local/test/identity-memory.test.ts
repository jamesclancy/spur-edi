import { describe, expect, it } from 'vitest';
import { MemoryIdentityProviderAdmin } from '../src/index.ts';

describe('memory identity provider admin test helper', () => {
  it('WP-810b AC1 resetClientProviders replaces the offered list as a client update does', async () => {
    const admin = new MemoryIdentityProviderAdmin();
    await admin.upsert({
      name: 'spur-a',
      type: 'saml',
      details: { metadataUrl: 'https://idp.example/m' },
    });
    await admin.setEnabled('spur-a', true);
    admin.resetClientProviders(['COGNITO', 'Google']);
    expect(admin.snapshot().enabled).toEqual(['COGNITO', 'Google']);
    // The provider itself is still held, so it can be offered again.
    await admin.setEnabled('spur-a', true);
    expect(admin.snapshot().enabled).toEqual(['COGNITO', 'Google', 'spur-a']);
  });
});
