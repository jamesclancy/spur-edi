import { readFileSync } from 'node:fs';
import { JSONB_COLUMN_SCHEMAS, uuidV7Schema } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { SEED_IDS, SEED_TENANTS, SEED_USERS, tenantSeed } from '../src/seed-data.ts';

const allIds = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Object.values(value as object).flatMap(allIds);

describe('development seed contents (WP-005, Q-005)', () => {
  it('REQ-CON-007 seed ids are fixed, distinct UUIDv7 values', () => {
    const ids = allIds(SEED_IDS);
    for (const slug of SEED_TENANTS)
      ids.push(...tenantSeed(slug).identifiers.map((i) => i.id as string));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(uuidV7Schema.safeParse(id).success, id).toBe(true);
    expect(tenantSeed('acme')).toEqual(tenantSeed('acme'));
  });

  it('Q-005 users are the mock-oauth2-server users of WP-002', () => {
    const config = readFileSync(
      new URL('../../../docker/mock-oauth2-server/config.json', import.meta.url),
      'utf8',
    );
    const mappings = (
      JSON.parse(config) as {
        tokenCallbacks: { requestMappings: { claims: { sub?: string; email?: string } }[] }[];
      }
    ).tokenCallbacks
      .flatMap((c) => c.requestMappings.map((m) => m.claims))
      // Per-user mappings carry a subject; the authorization_code mapping (browser sign-in, #91)
      // only adds audiences, and the subject comes from the login page.
      .filter((m) => m.sub !== undefined);
    expect(SEED_USERS.map((u) => ({ sub: u.oidcSubject, email: u.email }))).toEqual(
      mappings.map((m) => ({ sub: m.sub, email: m.email })),
    );
  });

  it('Q-005 acme has one member per role and globex one viewer', () => {
    expect(tenantSeed('acme').memberships.map((m) => m.role)).toEqual([
      'admin',
      'developer',
      'operator',
      'viewer',
    ]);
    expect(tenantSeed('globex').memberships).toEqual([
      { tenantId: SEED_IDS.tenants.globex, userId: SEED_IDS.users.viewer, role: 'viewer' },
    ]);
  });

  it('Q-005 each tenant has a self partner, two trading partners with identifiers and one group', () => {
    for (const slug of SEED_TENANTS) {
      const s = tenantSeed(slug);
      expect(s.partners.filter((p) => p.isSelf)).toHaveLength(1);
      expect(s.partners.filter((p) => !p.isSelf)).toHaveLength(2);
      for (const p of s.partners)
        expect(s.identifiers.some((i) => i.partnerId === p.id)).toBe(true);
      expect(s.groupMembers).toHaveLength(2);
      const rows = [s.tenant, ...s.partners, ...s.memberships, ...s.identifiers, s.group, s.apiKey];
      for (const row of rows) {
        expect('tenantId' in row ? row.tenantId : row.id).toBe(SEED_IDS.tenants[slug]);
      }
    }
  });

  it('REQ-DB-006 REQ-SEC-005 seed rows hold no secrets and no raw API key', () => {
    for (const slug of SEED_TENANTS) {
      const s = tenantSeed(slug);
      expect(Object.keys(s.apiKey)).not.toContain('keyHash');
      expect(JSON.stringify(s)).not.toMatch(/password|secret|token/i);
      expect(JSONB_COLUMN_SCHEMAS['tenant.settings'].safeParse(s.tenant.settings).success).toBe(
        true,
      );
      for (const p of s.partners) {
        expect(JSONB_COLUMN_SCHEMAS['partner.attributes'].safeParse(p.attributes).success).toBe(
          true,
        );
      }
    }
  });
});
