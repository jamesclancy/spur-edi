import { createHash } from 'node:crypto';
import { getTableColumns, type Table } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as schema from '../schema/index.ts';
import { parseBundleEntities } from '../src/repositories/bundle-import.ts';
import {
  type BundleScope,
  createBundlesRepository,
  settingsImage,
  withStoredSecrets,
} from '../src/repositories/bundles.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

// WP-522 config bundle repository against a recording client; the Postgres behaviour (RLS,
// content, versions) is covered by apps/api/test/bundles.int.test.ts.

const T = '01940000-0000-7000-8000-000000000001';
const X = '01940000-0000-7000-8000-00000000dead';
const none: Omit<BundleScope, 'all'> = {
  partnerIds: [],
  channelIds: [],
  routeIds: [],
  ruleIds: [],
  grammarIds: [],
  mappingIds: [],
  codeListIds: [],
};

describe('WP-522 bundles repository', () => {
  it('REQ-DB-006 readConfig never selects channel.secret_ref', async () => {
    const { db, sqlOf } = fakeDb([]);
    const result = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, { all: true, ...none }),
    );
    expect(result).toMatchObject({ ok: true, entities: { channels: [], partners: [] } });
    const channelSelect = sqlOf().find((s) => / from "channel"/.test(s));
    expect(channelSelect).toBeDefined();
    expect(channelSelect).not.toMatch(/secret_ref/);
  });

  it('REQ-SEC-001 readConfig reports scope ids the tenant cannot see', async () => {
    const { db } = fakeDb([]);
    const result = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, { all: false, ...none, routeIds: [X] }),
    );
    expect(result).toEqual({ ok: false, missing: [{ field: 'routeIds', ids: [X] }] });
  });

  it('WP-522 nextVersion locks the tenant and returns the highest version plus one', async () => {
    const { db, sqlOf } = fakeDb([[], [[4]]]);
    const version = await withTenant(db, T, (tx) => createBundlesRepository().nextVersion(tx, T));
    expect(version).toBe(5);
    expect(sqlOf()[0]).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/);
    expect(sqlOf()[1]).toMatch(/max\("version"\) from "config_bundle"/);
  });

  it('WP-522 get answers null for an id that is not a UUID without a query', async () => {
    const { db, sqlOf } = fakeDb([]);
    expect(await withTenant(db, T, (tx) => createBundlesRepository().get(tx, 'nope'))).toBeNull();
    expect(sqlOf()).toEqual([]);
  });
});

/** A row as node-postgres returns it in array mode: values in the table's column order. */
function row<T extends Table>(table: T, values: Partial<T['$inferSelect']>, omit: string[] = []) {
  return Object.keys(getTableColumns(table))
    .filter((k) => !omit.includes(k))
    .map((k) => (values as Record<string, unknown>)[k] ?? null);
}

const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const P1 = id(0x10);
const G1 = id(0x20);
const G2 = id(0x21);
const E1 = id(0x30);
const E2 = id(0x31);
const C1 = id(0x40);
const R1 = id(0x50);
const SHARED = id(0x60);
const GR = id(0x61);
const M1 = id(0x70);
const V1 = id(0x71);
const L1 = id(0x80);
const RU = id(0x90);

/** Answers for readConfig's queries, in its query order. */
const tenantRows = (): unknown[][] => [
  [['acme']],
  [
    row(schema.partner, {
      id: P1,
      tenantId: T,
      code: 'RETAILCO',
      name: 'RetailCo',
      isSelf: false,
      active: true,
      ackSlaMinutes: 60,
      attributes: { region: 'eu', apiToken: 'x' },
    }),
  ],
  [
    row(schema.partnerIdentifier, {
      id: id(0x11),
      tenantId: T,
      partnerId: P1,
      standard: 'x12',
      qualifier: 'ZZ',
      value: 'RETAILCO',
    }),
  ],
  [
    row(schema.partnerGroup, { id: G1, tenantId: T, code: 'TRADING', name: 'B' }),
    row(schema.partnerGroup, { id: G2, tenantId: T, code: 'TRADING', name: 'A' }),
  ],
  [row(schema.partnerGroupMember, { tenantId: T, groupId: G1, partnerId: P1 })],
  [
    row(schema.envelopeProfile, {
      id: E1,
      tenantId: T,
      partnerId: P1,
      editype: 'x12',
      settings: {},
    }),
    row(schema.envelopeProfile, {
      id: E2,
      tenantId: T,
      partnerId: null,
      editype: 'edifact',
      settings: {},
    }),
  ],
  [
    row(
      schema.channel,
      {
        id: C1,
        tenantId: T,
        code: 'SFTP-OUT',
        name: 'SFTP',
        direction: 'out',
        type: 'sftp',
        settings: { host: 'h', password: 'never' },
        timezone: 'UTC',
        archive: false,
        active: true,
      },
      ['secretRef'],
    ),
  ],
  [
    row(schema.route, {
      id: R1,
      tenantId: T,
      code: 'ORDERS',
      name: 'Orders',
      mode: 'translate',
      active: true,
      settings: {},
    }),
  ],
  [
    row(schema.routeInbound, {
      id: id(0x51),
      tenantId: T,
      routeId: R1,
      channelId: C1,
      editype: 'x12',
      fixedFromPartnerId: P1,
      unknownPartnerPolicy: 'error',
      seq: 1,
    }),
  ],
  [
    row(schema.routeOutbound, {
      id: id(0x52),
      tenantId: T,
      routeId: R1,
      channelId: C1,
      toGroupId: G1,
      envelopeProfileId: E1,
      mergePolicy: {},
      seq: 1,
    }),
  ],
  [
    row(schema.translationRule, {
      id: RU,
      tenantId: T,
      fromEditype: 'x12',
      fromMessageType: '850',
      alt: '',
      fromPartnerId: P1,
      toGroupId: G2,
      mappingId: M1,
      pinnedVersionId: V1,
      priority: 0,
      active: true,
    }),
  ],
  [
    row(schema.grammar, {
      id: SHARED,
      tenantId: null,
      editype: 'x12',
      messageType: '850',
      version: 1,
      status: 'published',
      body: {},
      checksum: 's',
    }),
    row(schema.grammar, {
      id: GR,
      tenantId: T,
      editype: 'x12',
      messageType: '850',
      version: 2,
      status: 'draft',
      extendsId: SHARED,
      body: { a: 1 },
      checksum: 't',
    }),
  ],
  [
    row(schema.mapping, {
      id: M1,
      tenantId: T,
      code: 'M',
      name: 'M',
      fromEditype: 'x12',
      fromMessageType: '850',
      toEditype: 'json',
      toMessageType: 'order',
      currentVersionId: V1,
    }),
  ],
  [
    row(schema.mappingVersion, {
      id: V1,
      tenantId: T,
      mappingId: M1,
      version: 3,
      source: 's',
      sdkVersion: '1',
      sourceHash: 'h',
      status: 'published',
      createdBy: id(0x101),
      createdAt: new Date('2026-12-01T00:00:00Z'),
    }),
  ],
  [
    row(schema.mappingTestCase, {
      id: id(0x72),
      tenantId: T,
      mappingId: M1,
      name: 'case',
      inputBlobKey: `t/${T}/tests/in`,
      ctxFixture: {},
      expectedBlobKey: `t/${T}/tests/out`,
    }),
  ],
  [
    row(schema.codeList, {
      id: L1,
      tenantId: T,
      code: 'UOM',
      name: 'U',
      columns: ['a'],
      updatedAt: new Date(),
    }),
  ],
  [
    row(schema.codeListEntry, { tenantId: T, listId: L1, key: 'KG', values: { a: 'kg' } }),
    row(schema.codeListEntry, { tenantId: T, listId: L1, key: 'EA', values: { a: 'ea' } }),
  ],
];

describe('WP-522 bundles repository content', () => {
  it('Q-076 SPEC-Q-215 readConfig keys entities by code and references by code', async () => {
    const { db } = fakeDb(tenantRows());
    const result = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, { all: true, ...none }),
    );
    if (!result.ok) throw new Error('expected ok');
    const e = result.entities;
    expect(result.tenantSlug).toBe('acme');
    expect(e.partners).toEqual([
      {
        code: 'RETAILCO',
        name: 'RetailCo',
        isSelf: false,
        active: true,
        ackSlaMinutes: 60,
        // REQ-DB-006: a secret-named key never leaves, even from attributes.
        attributes: { region: 'eu' },
        identifiers: [{ standard: 'x12', qualifier: 'ZZ', value: 'RETAILCO' }],
      },
    ]);
    // Two groups share a code: ordered by canonical content, the second gets ~2.
    expect(e.partnerGroups).toEqual([
      { code: 'TRADING', name: 'B', members: ['RETAILCO'] },
      { code: 'TRADING~2', name: 'A', members: [] },
    ]);
    expect(e.envelopeProfiles.map((p) => p.code)).toEqual(['*/edifact', 'RETAILCO/x12']);
    expect(e.channels[0]).toMatchObject({ code: 'SFTP-OUT', settings: { host: 'h' } });
    expect(JSON.stringify(e)).not.toMatch(/password|never|secretRef|apiToken/);
    expect(e.routes[0]).toMatchObject({
      inbound: [{ channel: 'SFTP-OUT', fixedFromPartner: 'RETAILCO', fixedToPartner: null }],
      outbound: [{ channel: 'SFTP-OUT', toGroup: 'TRADING', envelopeProfile: 'RETAILCO/x12' }],
    });
    expect(e.rules).toEqual([
      {
        code: 'x12/850//RETAILCO/*/*/TRADING~2',
        fromEditype: 'x12',
        fromMessageType: '850',
        alt: '',
        fromPartner: 'RETAILCO',
        fromGroup: null,
        toPartner: null,
        toGroup: 'TRADING~2',
        mapping: 'M',
        pinnedVersion: 3,
        priority: 0,
        active: true,
      },
    ]);
    expect(e.grammars).toEqual([
      {
        code: 'x12/850/2',
        editype: 'x12',
        messageType: '850',
        version: 2,
        status: 'draft',
        extends: { shared: true, editype: 'x12', messageType: '850', version: 1 },
        body: { a: 1 },
        checksum: 't',
      },
    ]);
    expect(e.mappings[0]).toMatchObject({
      code: 'M',
      currentVersion: 3,
      versions: [{ version: 3, source: 's' }],
      testCases: [{ name: 'case', ctxFixture: {} }],
    });
    expect(e.mappings[0]?.versions).not.toContainEqual(
      expect.objectContaining({ createdBy: expect.anything() }),
    );
    expect(e.codeLists[0]?.entries).toEqual([
      { key: 'EA', values: { a: 'ea' } },
      { key: 'KG', values: { a: 'kg' } },
    ]);
  });

  it('SPEC-Q-215 a selected scope holds the chosen entities, a partner with its own profiles', async () => {
    const { db } = fakeDb(tenantRows());
    const result = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, {
        all: false,
        ...none,
        partnerIds: [P1],
        ruleIds: [RU],
      }),
    );
    if (!result.ok) throw new Error('expected ok');
    const counts = Object.fromEntries(
      Object.entries(result.entities).map(([k, v]) => [k, v.length]),
    );
    expect(counts).toEqual({
      partners: 1,
      partnerGroups: 0,
      envelopeProfiles: 1,
      channels: 0,
      routes: 0,
      rules: 1,
      grammars: 0,
      mappings: 0,
      codeLists: 0,
    });
  });
});

describe('WP-522 settingsImage', () => {
  it('REQ-SEC-003 Q-199 drops secret names and SecretStore references at every level', () => {
    expect(
      settingsImage({
        syntaxIdentifier: 'UNOC',
        recipientReferenceRef: 'arn:secret:a',
        recipientReferenceQualifier: 'AA',
        passwordRef: { nested: 'x' },
        secret_ref: 'arn:secret:b',
        apiToken: 't',
        groups: [{ applicationPasswordRef: 'arn:secret:c', sender: { id: 'X' } }],
        flagRef: true,
      }),
    ).toEqual({
      syntaxIdentifier: 'UNOC',
      recipientReferenceQualifier: 'AA',
      groups: [{ sender: { id: 'X' } }],
      flagRef: true,
    });
  });

  it('WP-522 grammar bodies, code list values and test fixtures are exported as stored', async () => {
    const answers = tenantRows();
    // code_list_entry values with a column named like a secret word.
    answers[16] = [
      row(schema.codeListEntry, {
        tenantId: T,
        listId: L1,
        key: 'KG',
        values: { token: 'kg', unitRef: 'u' },
      }),
    ];
    const { db } = fakeDb(answers);
    const result = await withTenant(db, T, (tx) =>
      createBundlesRepository().readConfig(tx, T, { all: true, ...none }),
    );
    if (!result.ok) throw new Error('expected ok');
    expect(result.entities.codeLists[0]?.entries).toEqual([
      { key: 'KG', values: { token: 'kg', unitRef: 'u' } },
    ]);
  });
});

const emptyBundle = () => ({
  partners: [],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [],
  routes: [],
  rules: [],
  grammars: [],
  mappings: [],
  codeLists: [],
});
const exportedChannel = {
  code: 'AS2-IN',
  name: 'AS2 in',
  direction: 'in',
  type: 'as2',
  settings: { url: 'https://example.invalid' },
  scheduleCron: null,
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
};

describe('WP-522 bundle import', () => {
  it('Q-076 REQ-SEC-003 import keeps the target secret keys and treats absent ones as unchanged', () => {
    const stored = {
      url: 'https://old.example',
      password: 'p',
      recipientReferenceRef: 'arn:old',
      groups: { applicationPasswordRef: 'arn:group', sender: { id: 'OLD' } },
    };
    const imported = { url: 'https://new.example', groups: { sender: { id: 'NEW' } } };
    expect(withStoredSecrets(imported, stored)).toEqual({
      url: 'https://new.example',
      password: 'p',
      recipientReferenceRef: 'arn:old',
      groups: { applicationPasswordRef: 'arn:group', sender: { id: 'NEW' } },
    });
    expect(withStoredSecrets(imported, undefined)).toEqual(imported);
  });

  it('REQ-SEC-003 parseBundleEntities strips secret keys from settings and refuses a secretRef', () => {
    const parsed = parseBundleEntities({
      ...emptyBundle(),
      channels: [{ ...exportedChannel, settings: { url: 'u', password: 'x', tokenRef: 'arn:x' } }],
    });
    expect(parsed.channels[0]?.settings).toEqual({ url: 'u' });
    expect(() =>
      parseBundleEntities({
        ...emptyBundle(),
        channels: [{ ...exportedChannel, secretRef: 'arn:x' }],
      }),
    ).toThrow(/Invalid channels entry/);
  });

  it('SPEC-Q-215 parseBundleEntities refuses a derived code that does not match its fields', () => {
    const profile = { code: 'ACME/x12', partner: 'ACME', editype: 'x12', settings: {} };
    expect(
      parseBundleEntities({ ...emptyBundle(), envelopeProfiles: [profile] }).envelopeProfiles,
    ).toHaveLength(1);
    expect(
      parseBundleEntities({
        ...emptyBundle(),
        envelopeProfiles: [{ ...profile, code: 'ACME/x12~2' }],
      }).envelopeProfiles,
    ).toHaveLength(1);
    expect(() =>
      parseBundleEntities({
        ...emptyBundle(),
        envelopeProfiles: [{ ...profile, code: 'OTHER/x12' }],
      }),
    ).toThrow(/wrong code/);
  });
});

describe('WP-522 Q-217 bundle entity checks', () => {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const version = { version: 1, source: 's', compiledJs: 'c', sourceMap: null, sdkVersion: '1' };
  const mappingEntity = {
    code: 'M',
    name: 'M',
    fromEditype: 'json',
    fromMessageType: 'order',
    toEditype: 'x12',
    toMessageType: '850',
    currentVersion: 1,
  };
  const partner = (code: string, value: string) => ({
    code,
    name: code,
    isSelf: false,
    active: true,
    ackSlaMinutes: 60,
    attributes: {},
    identifiers: [{ standard: 'x12', qualifier: 'ZZ', value }],
  });

  it.each([
    ['a channel direction', { channels: [{ ...exportedChannel, direction: 'sideways' }] }],
    ['a channel type', { channels: [{ ...exportedChannel, type: 'AS 2' }] }],
    [
      'a route mode',
      {
        routes: [
          {
            code: 'R',
            name: 'R',
            mode: 'teleport',
            active: true,
            settings: {},
            inbound: [],
            outbound: [],
          },
        ],
      },
    ],
    [
      'a grammar status',
      {
        grammars: [
          {
            code: 'x12/850/1',
            editype: 'x12',
            messageType: '850',
            version: 1,
            status: 'final',
            extends: null,
            body: {},
            checksum: 'c',
          },
        ],
      },
    ],
    ['an integer out of range', { partners: [{ ...partner('A', 'A'), ackSlaMinutes: 2 ** 40 }] }],
    ['NUL in text', { channels: [{ ...exportedChannel, name: 'a\u0000b' }] }],
    [
      'a repeated code list key',
      {
        codeLists: [
          {
            code: 'UOM',
            name: 'U',
            columns: [],
            entries: [
              { key: 'KG', values: {} },
              { key: 'KG', values: {} },
            ],
          },
        ],
      },
    ],
    ['a repeated group member', { partnerGroups: [{ code: 'G', name: 'G', members: ['A', 'A'] }] }],
  ])('REQ-DB-004 parseBundleEntities refuses %s with CONFIG_INVALID', (_, content) => {
    expect(() => parseBundleEntities({ ...emptyBundle(), ...content })).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringMatching(/^Invalid /),
      }),
    );
  });

  it('REQ-ACK-004 WP-317 AC5 CR-032 a bundle deadline may be null; 0 or less is read as null', () => {
    const partners = [
      { ...partner('A', 'A'), ackSlaMinutes: null, attributes: { acknowledgesOurFiles: true } },
      { ...partner('B', 'B'), ackSlaMinutes: 0 },
      { ...partner('C', 'C'), ackSlaMinutes: -5 },
      // Exported before the change: a number and no setting.
      partner('D', 'D'),
    ];
    const parsed = parseBundleEntities({ ...emptyBundle(), partners }).partners;
    expect(parsed.map((p) => [p.code, p.ackSlaMinutes, p.attributes])).toEqual([
      ['A', null, { acknowledgesOurFiles: true }],
      ['B', null, {}],
      ['C', null, {}],
      ['D', 60, {}],
    ]);
  });

  it('REQ-DB-004 two bundle partners sharing an identifier are refused', () => {
    expect(() =>
      parseBundleEntities({ ...emptyBundle(), partners: [partner('A', 'X'), partner('B', 'X')] }),
    ).toThrow('partners B and A share the identifier x12/ZZ/X');
  });

  it('REQ-SCR-001 SPEC-Q-217 a version whose sourceHash is not the SHA-256 of its source is refused', () => {
    const m = mappingEntity;
    const ok = { ...m, versions: [{ ...version, notes: null, sourceHash: hash('s') }] };
    expect(parseBundleEntities({ ...emptyBundle(), mappings: [ok] }).mappings).toHaveLength(1);
    const forged = { ...m, versions: [{ ...version, notes: null, sourceHash: hash('other') }] };
    expect(() => parseBundleEntities({ ...emptyBundle(), mappings: [forged] })).toThrow(
      'mappings M version 1 has a sourceHash that is not the SHA-256 of its source',
    );
  });
});
