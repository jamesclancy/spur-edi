import { describe, expect, it } from 'vitest';
import { applyConfigImport, type ImportChange } from '../src/repositories/bundle-import.ts';
import { BUNDLE_ENTITY_TYPES, type BundleIds } from '../src/repositories/bundles.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

// WP-522 import writes against a recording client; apps/api/test/bundles.int.test.ts runs them
// against Postgres.

const T = '01940000-0000-7000-8000-000000000001';
const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const ACTOR = id(0xa0);
const NOW = new Date('2026-12-22T10:00:00Z');
const [P1, POLD, G1, C1, COLD, R1, RU, M1, V1, V2, SHARED, LIST] = [
  0x10, 0x11, 0x20, 0x40, 0x41, 0x50, 0x90, 0x70, 0x71, 0x72, 0x60, 0x80,
].map(id) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];

function targetIds(): BundleIds {
  const ids = Object.fromEntries(BUNDLE_ENTITY_TYPES.map((t) => [t, new Map()])) as BundleIds;
  ids.partners.set('RETAILCO', P1).set('OLD', POLD);
  ids.partnerGroups.set('TRADING', G1);
  ids.channels.set('AS2-IN', C1).set('OLD', COLD);
  ids.routes.set('ORDERS', R1);
  ids.rules.set('json/order//*/*/*/*', RU);
  ids.mappings.set('M', M1);
  ids.codeLists.set('UOM', LIST);
  return ids;
}

/** Answers by statement: the lookups apply reads, empty for every write. */
const answers = (sql: string): unknown[] => {
  if (/^select .* from "mapping_version"/.test(sql)) {
    return [
      [V1, M1, 1, 'published'],
      [V2, M1, 2, 'draft'],
    ];
  }
  if (/^select .* from "grammar"/.test(sql)) return [[SHARED, null, 'x12', '850', 1]];
  if (/^select "settings" from "envelope_profile"/.test(sql)) {
    return [[{ editype: 'edifact', recipientReferenceRef: 'arn:target' }]];
  }
  if (/^select "settings" from "channel"/.test(sql)) {
    return [[{ url: 'https://old.example', tokenRef: 'arn:token' }]];
  }
  if (/^select "settings" from "route"/.test(sql)) return [[{}]];
  if (/^select "seq", "merge_policy" from "route_outbound"/.test(sql)) {
    return [[1, { kind: 'none' }]];
  }
  return [];
};

const PARTNER = {
  name: 'Big Box',
  isSelf: false,
  active: true,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [{ standard: 'x12', qualifier: 'ZZ', value: 'BIGBOX' }],
};
const CHANNEL = {
  name: 'AS2 in',
  direction: 'in',
  type: 'as2',
  settings: { url: 'https://new.example' },
  scheduleCron: null,
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
};
const VERSION = {
  source: 's',
  compiledJs: 'c',
  sourceMap: null,
  sdkVersion: '1.0.0',
  sourceHash: 'h',
  notes: null,
};
const MAPPING = {
  code: 'M',
  name: 'M',
  fromEditype: 'json',
  fromMessageType: 'order',
  toEditype: 'x12',
  toMessageType: '850',
  currentVersion: 3,
  versions: [
    { version: 1, ...VERSION },
    { version: 3, ...VERSION },
  ],
};
const RULE = {
  code: 'json/order//*/*/*/TRADING~2',
  fromEditype: 'json',
  fromMessageType: 'order',
  alt: '',
  fromPartner: null,
  fromGroup: null,
  toPartner: null,
  toGroup: 'TRADING~2',
  mapping: 'M',
  pinnedVersion: 1,
  priority: 0,
  active: true,
};
const ROUTE = {
  code: 'ORDERS',
  name: 'Orders',
  mode: 'translate',
  active: true,
  settings: {},
  inbound: [
    {
      seq: 1,
      channel: 'AS2-IN',
      editype: 'json',
      messageType: null,
      fixedFromPartner: null,
      fixedToPartner: 'BIGBOX',
      unknownPartnerPolicy: 'error',
    },
  ],
  outbound: [
    {
      seq: 1,
      channel: 'AS2-IN',
      editype: null,
      messageType: null,
      toPartner: 'RETAILCO',
      toGroup: null,
      testIndicator: null,
      envelopeProfile: 'BIGBOX/edifact',
      mergePolicy: { kind: 'none' },
    },
  ],
};

const change = (
  type: ImportChange['type'],
  code: string,
  action: ImportChange['action'],
  after: Record<string, unknown> | null = null,
): ImportChange => ({ type, code, action, after });

let counter = 0;
const options = { actorId: ACTOR, now: NOW, newId: () => id(0x1000 + ++counter) };

async function apply(changes: ImportChange[], ids = targetIds()) {
  const fake = fakeDb(answers);
  const applied = await withTenant(fake.db, T, (tx) =>
    applyConfigImport(tx, T, ids, changes, options),
  );
  return { applied, ...fake, ids };
}

describe('WP-522 applyConfigImport', () => {
  it('Q-076 writes every entity type in reference order and resolves codes', async () => {
    const { applied, statements, ids } = await apply([
      // Given out of order on purpose: routes and rules reference what comes later here.
      change('routes', 'ORDERS', 'update', ROUTE),
      change('rules', RULE.code, 'create', RULE),
      change('partners', 'BIGBOX', 'create', { code: 'BIGBOX', ...PARTNER }),
      change('partners', 'RETAILCO', 'update', { code: 'RETAILCO', ...PARTNER, identifiers: [] }),
      change('partnerGroups', 'TRADING~2', 'create', {
        code: 'TRADING~2',
        name: 'Trading',
        members: ['BIGBOX', 'RETAILCO'],
      }),
      change('envelopeProfiles', 'BIGBOX/edifact', 'create', {
        code: 'BIGBOX/edifact',
        partner: 'BIGBOX',
        editype: 'edifact',
        settings: { editype: 'edifact', syntaxIdentifier: 'UNOB' },
      }),
      change('channels', 'AS2-IN', 'update', { code: 'AS2-IN', ...CHANNEL }),
      change('grammars', 'x12/850/2', 'create', {
        code: 'x12/850/2',
        editype: 'x12',
        messageType: '850',
        version: 2,
        status: 'published',
        extends: { shared: true, editype: 'x12', messageType: '850', version: 1 },
        body: { segments: [] },
        checksum: 'c',
      }),
      change('codeLists', 'UOM', 'update', {
        code: 'UOM',
        name: 'Units',
        columns: ['x12'],
        entries: [{ key: 'KG', values: { x12: 'KG' } }],
      }),
      change('mappings', 'M', 'update', MAPPING),
      change('partners', 'OLD', 'delete'),
      change('channels', 'OLD', 'delete'),
      change('rules', 'json/order//*/*/*/*', 'delete'),
      change('channels', 'NEVER-THERE', 'delete'),
    ]);
    expect(applied.map((a) => `${a.table} ${a.code} ${a.action}`)).toEqual([
      'partner BIGBOX create',
      'partner RETAILCO update',
      'partner OLD delete',
      'partner_group TRADING~2 create',
      'envelope_profile BIGBOX/edifact create',
      'channel AS2-IN update',
      'channel OLD delete',
      'grammar x12/850/2 create',
      'code_list UOM update',
      'mapping M update',
      'translation_rule json/order//*/*/*/TRADING~2 create',
      'translation_rule json/order//*/*/*/* delete',
      'route ORDERS update',
    ]);
    const find = (re: RegExp) => statements.filter((s) => re.test(s.sql));
    const bigbox = ids.partners.get('BIGBOX') as string;
    const group = ids.partnerGroups.get('TRADING~2') as string;
    // The group is stored under its natural code (SPEC-Q-215).
    expect(find(/^insert into "partner_group"/)[0]?.params).toContain('TRADING');
    expect(find(/^insert into "partner_group_member"/)[0]?.params).toEqual([
      T,
      group,
      bigbox,
      T,
      group,
      P1,
    ]);
    // Identifiers are replaced after every partner is written.
    expect(find(/^delete from "partner_identifier"/)[0]?.params).toEqual([P1]);
    expect(find(/^insert into "partner_identifier"/)[0]?.params).toContain('BIGBOX');
    // REQ-SEC-003: the channel keeps its secret_ref (never written) and its own references.
    const channelUpdate = find(/^update "channel" set "code"/)[0];
    expect(channelUpdate?.sql).not.toMatch(/secret_ref/);
    expect(channelUpdate?.params).toContainEqual(
      JSON.stringify({ url: 'https://new.example', tokenRef: 'arn:token' }),
    );
    expect(find(/^update "partner" set "active"/)[0]?.params).toEqual([false, POLD]);
    expect(find(/^update "channel" set "active"/)[0]?.params).toEqual([false, COLD]);
    expect(find(/^update "translation_rule" set "active"/)[0]?.params).toEqual([false, RU]);
    // Grammar extends resolves to the shared pack after the grammar exists.
    expect(find(/^update "grammar" set "extends_id"/)[0]?.params).toEqual([
      SHARED,
      ids.grammars.get('x12/850/2'),
    ]);
    expect(find(/^insert into "code_list_entry"/)).toHaveLength(1);
    // Only the missing published version is added, by the importing user.
    const versions = find(/^insert into "mapping_version"/);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.params).toContain(ACTOR);
    expect(versions[0]?.params).toContain(3);
    const newVersion = versions[0]?.params[0];
    expect(find(/^update "mapping" set "current_version_id"/)[0]?.params).toEqual([newVersion, M1]);
    expect(find(/^insert into "translation_rule"/)[0]?.params).toEqual(
      expect.arrayContaining([group, M1, V1]),
    );
    // Legs are replaced; the outbound leg keeps the stored leg's secret keys (none here).
    expect(find(/^delete from "route_(inbound|outbound)"/)).toHaveLength(2);
    expect(find(/^insert into "route_inbound"/)[0]?.params).toEqual(
      expect.arrayContaining([C1, bigbox]),
    );
    expect(find(/^insert into "route_outbound"/)[0]?.params).toEqual(
      expect.arrayContaining([C1, P1, ids.envelopeProfiles.get('BIGBOX/edifact')]),
    );
  });

  it('Q-199 an updated envelope profile keeps the target SecretStore reference', async () => {
    const ids = targetIds();
    ids.envelopeProfiles.set('RETAILCO/edifact', id(0x30));
    const { statements } = await apply(
      [
        change('envelopeProfiles', 'RETAILCO/edifact', 'update', {
          code: 'RETAILCO/edifact',
          partner: 'RETAILCO',
          editype: 'edifact',
          settings: { editype: 'edifact', syntaxIdentifier: 'UNOB' },
        }),
      ],
      ids,
    );
    const update = statements.find((s) => /^update "envelope_profile"/.test(s.sql));
    expect(update?.params).toContainEqual(
      JSON.stringify({
        editype: 'edifact',
        syntaxIdentifier: 'UNOB',
        recipientReferenceRef: 'arn:target',
      }),
    );
  });

  it.each([
    [
      'a reference that resolves nowhere',
      change('rules', 'x', 'create', { ...RULE, toGroup: null, mapping: 'NOPE' }),
      'rules x names mapping NOPE, which is neither in the bundle nor in this tenant',
    ],
    [
      'a version number held by a draft',
      change('mappings', 'M', 'update', { ...MAPPING, versions: [{ version: 2, ...VERSION }] }),
      'mappings M version 2 is a draft version in this tenant',
    ],
    [
      'a current version that does not exist',
      change('mappings', 'M', 'update', { ...MAPPING, currentVersion: 9 }),
      'mappings M names version 9',
    ],
    [
      'a pinned version that does not exist',
      change('rules', 'r', 'create', { ...RULE, toGroup: null, pinnedVersion: 9 }),
      'rules r names mapping version M/9',
    ],
    [
      'an extended grammar that does not exist',
      change('grammars', 'x12/850/2', 'create', {
        code: 'x12/850/2',
        editype: 'x12',
        messageType: '850',
        version: 2,
        status: 'published',
        extends: { shared: false, editype: 'x12', messageType: '850', version: 1 },
        body: { segments: [] },
        checksum: 'c',
      }),
      'grammars x12/850/2 names grammar x12/850/1',
    ],
    [
      'settings that fail their schema',
      change('envelopeProfiles', '*/x12', 'create', {
        code: '*/x12',
        partner: null,
        editype: 'x12',
        settings: { nope: true },
      }),
      'envelopeProfiles */x12: Invalid value for envelope_profile.settings',
    ],
  ])('Q-076 refuses %s with CONFIG_INVALID', async (_, refused, message) => {
    await expect(apply([refused])).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining(message),
    });
  });

  it('Q-074 an entity type without deactivation cannot be deleted', async () => {
    await expect(apply([change('codeLists', 'UOM', 'delete')])).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    const { applied } = await apply([change('routes', 'ORDERS', 'delete')]);
    expect(applied).toMatchObject([{ table: 'route', entityId: R1 }]);
  });
});

describe('WP-522 Q-217 point 5 bundle faults never reach Postgres as INTERNAL', () => {
  it('REQ-DB-004 an identifier held by a partner the import does not write is CONFIG_INVALID', async () => {
    const fake = fakeDb((sql) =>
      /^select .* from "partner_identifier"/.test(sql)
        ? [[POLD, 'x12', 'ZZ', 'BIGBOX']]
        : answers(sql),
    );
    await expect(
      withTenant(fake.db, T, (tx) =>
        applyConfigImport(
          tx,
          T,
          targetIds(),
          [change('partners', 'BIGBOX', 'create', { code: 'BIGBOX', ...PARTNER })],
          options,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'partners BIGBOX: identifier x12/ZZ/BIGBOX belongs to partner OLD in this tenant',
    });
    expect(fake.sqlOf().some((s) => /^insert into "partner_identifier"/.test(s))).toBe(false);
  });

  it('REQ-DB-004 a database rule the checks miss is CONFIG_INVALID naming the entity', async () => {
    const fake = fakeDb((sql) => {
      if (/^insert into "partner"/.test(sql)) {
        throw Object.assign(new Error('Failed query'), {
          cause: Object.assign(new Error('duplicate key'), { code: '23505' }),
        });
      }
      return answers(sql);
    });
    await expect(
      withTenant(fake.db, T, (tx) =>
        applyConfigImport(
          tx,
          T,
          targetIds(),
          [change('partners', 'BIGBOX', 'create', { code: 'BIGBOX', ...PARTNER })],
          options,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'partners BIGBOX: the value breaks a database rule',
      details: { sqlState: '23505' },
    });
  });

  it('REQ-API-004 a connection failure stays a server error', async () => {
    const fake = fakeDb((sql) => {
      if (/^insert into "partner"/.test(sql)) throw new Error('connection reset');
      return answers(sql);
    });
    await expect(
      withTenant(fake.db, T, (tx) =>
        applyConfigImport(
          tx,
          T,
          targetIds(),
          [change('partners', 'BIGBOX', 'create', { code: 'BIGBOX', ...PARTNER })],
          options,
        ),
      ),
    ).rejects.not.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});
