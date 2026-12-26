import { uuidV5Schema } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  maskEmail,
  parseCreateTenantInput,
  tenantIdForSlug,
  tenantSlugSchema,
} from '../src/tenant-bootstrap.ts';

// WP-606b deliverable 1 and 2: the input checks of the tenant bootstrap, without a database.

describe('WP-606b tenant bootstrap input', () => {
  it.each(['acme', 'globex', 'holdout-d-01', 'a1'])('REQ-CON-003 AC4 accepts the slug %s', (s) => {
    expect(tenantSlugSchema.safeParse(s).success).toBe(true);
  });

  it.each([
    '',
    'a',
    'Acme',
    '1acme',
    '-acme',
    'acme-',
    'ac me',
    'acme_co',
    'a'.repeat(64),
    // A slug shaped like a UUID would be ambiguous in x-spur-tenant, which takes either (Q-070).
    '0194aaaa-0000-7000-8000-000000000001',
    'abcdef01-2345-4678-9abc-def012345678',
  ])('REQ-CON-003 AC4 SPEC-Q-830 refuses the slug %j', (s) => {
    expect(tenantSlugSchema.safeParse(s).success).toBe(false);
  });

  it('REQ-CON-003 AC4 refuses unknown fields and names every bad field, never a value', () => {
    let caught: unknown;
    try {
      parseCreateTenantInput({
        slug: 'ok-slug',
        name: ' ',
        adminEmail: 'secret-person@',
        extra: 1,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { fields: ['adminEmail', 'extra', 'name'] },
    });
    expect(JSON.stringify(caught)).not.toContain('secret-person');
    expect(String((caught as Error).message)).not.toContain('secret-person');
  });

  it('REQ-CON-003 trims the name and the key name and keeps the email as given', () => {
    expect(
      parseCreateTenantInput({
        slug: 'ok-slug',
        name: '  Acme  ',
        adminEmail: 'Ops@Example.com',
        apiKeyName: ' ci ',
      }),
    ).toEqual({ slug: 'ok-slug', name: 'Acme', adminEmail: 'Ops@Example.com', apiKeyName: 'ci' });
  });

  it('Q-698 SPEC-Q-831 the tenant id is a UUIDv5 of the slug, the same on every call', () => {
    const id = tenantIdForSlug('acme');
    expect(uuidV5Schema.safeParse(id).success).toBe(true);
    expect(tenantIdForSlug('acme')).toBe(id);
    expect(tenantIdForSlug('acme-2')).not.toBe(id);
  });

  it('WP-606b maskEmail keeps the first character and the domain only', () => {
    expect(maskEmail('ops.admin@example.com')).toBe('o***@example.com');
    expect(maskEmail('x@example.com')).toBe('x***@example.com');
    expect(maskEmail('broken')).toBe('***');
  });
});
