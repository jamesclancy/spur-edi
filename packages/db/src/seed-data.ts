import type {
  apiKey,
  appUser,
  membership,
  partner,
  partnerGroup,
  partnerGroupMember,
  partnerIdentifier,
  tenant,
} from '../schema/index.ts';

/**
 * Development seed contents (Q-005): fixed UUIDv7-shaped ids so tests can refer to them.
 * No secrets: API keys are stored as salted hashes of random keys made at seed time
 * (REQ-SEC-005, REQ-DB-006), and there are no channels.
 */

/** Fixed time for seeded rows; the seed never reads the clock, so re-runs are identical. */
export const SEED_TIME = new Date('2026-01-01T00:00:00.000Z');

const id = (suffix: number) => `01940000-0000-7000-8000-${suffix.toString(16).padStart(12, '0')}`;

export const SEED_IDS = {
  tenants: { acme: id(0x1), globex: id(0x2) },
  users: { admin: id(0x101), developer: id(0x102), operator: id(0x103), viewer: id(0x104) },
  partners: {
    acme: { self: id(0x1001), retailco: id(0x1002), bigbox: id(0x1003) },
    globex: { self: id(0x2001), retailco: id(0x2002), bigbox: id(0x2003) },
  },
  groups: { acme: id(0x1201), globex: id(0x2201) },
  apiKeys: { acme: id(0x1301), globex: id(0x2301) },
} as const;

export type SeedTenant = keyof typeof SEED_IDS.tenants;
export const SEED_TENANTS = ['acme', 'globex'] as const satisfies readonly SeedTenant[];

type Role = (typeof SEED_ROLES)[number];
const SEED_ROLES = ['admin', 'developer', 'operator', 'viewer'] as const;

/** The mock-oauth2-server users of WP-002 (docker/mock-oauth2-server/config.json). */
export const SEED_USERS: (typeof appUser.$inferInsert)[] = [
  {
    id: SEED_IDS.users.admin,
    oidcSubject: '00000000-0000-4000-8000-00000000a001',
    email: 'admin@spur.local',
    name: 'Local Admin',
  },
  {
    id: SEED_IDS.users.developer,
    oidcSubject: '00000000-0000-4000-8000-00000000a002',
    email: 'developer@spur.local',
    name: 'Local Developer',
  },
  {
    id: SEED_IDS.users.operator,
    oidcSubject: '00000000-0000-4000-8000-00000000a003',
    email: 'operator@spur.local',
    name: 'Local Operator',
  },
  {
    id: SEED_IDS.users.viewer,
    oidcSubject: '00000000-0000-4000-8000-00000000a004',
    email: 'viewer@spur.local',
    name: 'Local Viewer',
  },
];

export interface TenantSeed {
  tenant: typeof tenant.$inferInsert;
  memberships: (typeof membership.$inferInsert)[];
  partners: (typeof partner.$inferInsert)[];
  identifiers: (typeof partnerIdentifier.$inferInsert)[];
  group: typeof partnerGroup.$inferInsert;
  groupMembers: (typeof partnerGroupMember.$inferInsert)[];
  /** The API key row without `keyHash`, which the seed computes from a random key. */
  apiKey: Omit<typeof apiKey.$inferInsert, 'keyHash'>;
}

const NAMES: Record<SeedTenant, string> = { acme: 'Acme Corporation', globex: 'Globex' };
/** acme has one member per role; globex has the viewer only (Q-005). */
const ROLES: Record<SeedTenant, Role[]> = { acme: [...SEED_ROLES], globex: ['viewer'] };
/** Per-tenant identifier prefix so identifiers differ between tenants. */
const GLN_PREFIX: Record<SeedTenant, string> = { acme: '40000000', globex: '50000000' };

/** The seed rows of one tenant. */
export function tenantSeed(slug: SeedTenant): TenantSeed {
  const tenantId = SEED_IDS.tenants[slug];
  const partners = SEED_IDS.partners[slug];
  const identifierId = (n: number) => id((slug === 'acme' ? 0x1100 : 0x2100) + n);
  const gln = (n: number) => `${GLN_PREFIX[slug]}${String(n).padStart(5, '0')}`;
  return {
    tenant: { id: tenantId, slug, name: NAMES[slug], settings: {}, createdAt: SEED_TIME },
    memberships: ROLES[slug].map((role) => ({ tenantId, userId: SEED_IDS.users[role], role })),
    // CR-032: no deadline of their own, so local setups show the tenant default, then 24 hours.
    partners: [
      { id: partners.self, code: 'SELF', name: `${NAMES[slug]} (self)`, isSelf: true },
      { id: partners.retailco, code: 'RETAILCO', name: 'RetailCo', isSelf: false },
      { id: partners.bigbox, code: 'BIGBOX', name: 'BigBox', isSelf: false },
    ].map((p) => ({ ...p, tenantId, active: true, ackSlaMinutes: null, attributes: {} })),
    identifiers: [
      { n: 1, partnerId: partners.self, standard: 'edifact', qualifier: '14', value: gln(1) },
      { n: 2, partnerId: partners.self, standard: 'x12', qualifier: 'ZZ', value: `${slug}-self` },
      { n: 3, partnerId: partners.retailco, standard: 'edifact', qualifier: '14', value: gln(2) },
      {
        n: 4,
        partnerId: partners.bigbox,
        standard: 'x12',
        qualifier: 'ZZ',
        value: `${slug}-bigbox`,
      },
    ].map(({ n, ...rest }) => ({ id: identifierId(n), tenantId, ...rest })),
    group: { id: SEED_IDS.groups[slug], tenantId, code: 'TRADING', name: 'Trading partners' },
    groupMembers: [partners.retailco, partners.bigbox].map((partnerId) => ({
      tenantId,
      groupId: SEED_IDS.groups[slug],
      partnerId,
    })),
    apiKey: {
      id: SEED_IDS.apiKeys[slug],
      tenantId,
      name: 'Local development key',
      scopes: ['viewer'],
      createdBy: SEED_IDS.users[ROLES[slug][0] ?? 'viewer'],
    },
  };
}
