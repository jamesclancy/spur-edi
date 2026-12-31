// @vitest-environment happy-dom
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import type { JsonSchema } from '@spur/ui';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import {
  archivedLegCount,
  CLONE_CLEARED_SETTINGS,
  copyChannel,
  copyPartner,
  copyRoute,
  withoutWriteOnly,
} from '../src/lib/config/copy';
import { buildFormSchemas } from '../src/lib/form-schemas';
import { route } from './routing-fixture';

const schemas = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});
const formFor = (type: string, direction: 'IN' | 'OUT') => {
  const form = schemas.channels.find((c) => c.type === type && c.direction === direction);
  if (!form) throw new Error(`no ${type} ${direction} form`);
  return form;
};

const sftp = {
  code: 'GLOBEX-SFTP',
  name: 'Globex SFTP',
  type: 'sftp',
  direction: 'IN' as const,
  active: true,
  archive: true,
  hasSecret: true,
  settings: {
    host: 'sftp.globex.test',
    port: 2222,
    username: 'acme',
    hostKeys: [`SHA256:${'a'.repeat(43)}`],
    inboundPath: '/out',
    postAction: 'move',
    moveTo: '/out/done',
    maxFilesPerPoll: 50,
    include: { kind: 'glob', pattern: '*.edi' },
  },
  scheduleCron: '*/5 * * * *',
  timezone: 'Europe/Berlin',
  filenameTemplate: null,
};

describe('WP-827 copyChannel (AC1)', () => {
  it('REQ-WEB-012 REQ-CH-004 AC1 clears code, name, host, user and paths and keeps the rest', () => {
    const copy = copyChannel(sftp, formFor('sftp', 'IN'));
    expect(copy).toEqual({
      code: '',
      name: '',
      type: 'sftp',
      direction: 'IN',
      active: true,
      archive: true,
      settings: {
        port: 2222,
        postAction: 'move',
        maxFilesPerPoll: 50,
        include: { kind: 'glob', pattern: '*.edi' },
      },
      scheduleCron: '*/5 * * * *',
      timezone: 'Europe/Berlin',
      filenameTemplate: null,
    });
    // The source is not touched.
    expect(sftp.settings.host).toBe('sftp.globex.test');
    expect(sftp.settings.moveTo).toBe('/out/done');
  });

  it('REQ-CH-004 AC1 never carries a secret: hasSecret is dropped and secret names never survive', () => {
    const stored = {
      ...sftp,
      settings: { ...sftp.settings, password: 'hunter2', nested: { privateKey: 'k', keep: 1 } },
    };
    const copy = copyChannel(stored, formFor('sftp', 'IN'));
    expect(copy).not.toHaveProperty('hasSecret');
    expect(JSON.stringify(copy)).not.toMatch(/hunter2|privateKey/);
    expect(copy.settings).toMatchObject({ nested: { keep: 1 } });
  });

  it('REQ-WEB-012 AC1 Q-1086 clears host-like and path-like fields of other channel types', () => {
    const http = copyChannel(
      {
        ...sftp,
        type: 'http-out',
        direction: 'OUT',
        settings: {
          url: 'https://globex.test/in',
          method: 'PUT',
          auth: { kind: 'oauth2ClientCredentials', authUrl: 'https://id.globex.test', scopes: [] },
        },
      },
      formFor('http-out', 'OUT'),
    );
    expect(http.settings).toEqual({
      method: 'PUT',
      auth: { kind: 'oauth2ClientCredentials', scopes: [] },
    });
    const db = copyChannel(
      {
        ...sftp,
        type: 'database',
        settings: { host: 'db', user: 'u', database: 'edi', dialect: 'mysql', query: 'select 1' },
      },
      formFor('database', 'IN'),
    );
    expect(db.settings).toEqual({ database: 'edi', dialect: 'mysql', query: 'select 1' });
    const s3 = copyChannel(
      {
        ...sftp,
        type: 's3',
        direction: 'OUT',
        settings: { bucket: 'b', endpoint: 'http://s3', keyPrefix: 'globex/', region: 'eu-west-1' },
      },
      formFor('s3', 'OUT'),
    );
    expect(s3.settings).toEqual({ bucket: 'b', region: 'eu-west-1' });
  });

  it('REQ-WEB-012 AC1 a settings value that is not an object becomes an empty object', () => {
    expect(copyChannel({ ...sftp, settings: 'x' }, formFor('sftp', 'IN')).settings).toEqual({});
    expect(copyChannel({ ...sftp, settings: null }, undefined).settings).toEqual({});
  });
});

describe('WP-827 copyPartner (AC2)', () => {
  const partner = {
    id: 'p1',
    code: 'GLOBEX',
    name: 'Globex',
    isSelf: true,
    active: false,
    ackSlaMinutes: 90,
    attributes: { acknowledgement: { kind: 'x12-997', when: 'always' } },
    identifiers: [{ standard: 'X12', qualifier: 'ZZ', value: 'GLOBEX' }],
  };

  it('REQ-WEB-012 AC2 clears code, name, identifiers and isSelf and keeps the rest', () => {
    expect(copyPartner(partner, schemas.partner)).toEqual({
      code: '',
      name: '',
      isSelf: false,
      active: false,
      ackSlaMinutes: 90,
      attributes: { acknowledgement: { kind: 'x12-997', when: 'always' } },
      identifiers: [],
    });
    expect(partner.identifiers).toHaveLength(1);
    expect(partner.code).toBe('GLOBEX');
  });

  it('REQ-WEB-012 AC2 attributes marked write-only are dropped; null attributes stay out', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        attributes: { type: 'object', properties: { token: { type: 'string', writeOnly: true } } },
      },
    };
    const copy = copyPartner({ ...partner, attributes: { token: 't', note: 'n' } }, schema);
    expect(copy.attributes).toEqual({ note: 'n' });
    expect(copyPartner({ ...partner, attributes: null, ackSlaMinutes: null })).toMatchObject({
      attributes: undefined,
      ackSlaMinutes: null,
    });
  });
});

describe('WP-827 copyRoute (AC3)', () => {
  it('REQ-WEB-012 AC3 keeps every leg on the same channels and partners, without ids', () => {
    const copy = copyRoute(route);
    expect(copy.code).toBe('');
    expect(copy.name).toBe('');
    expect(copy).not.toHaveProperty('id');
    expect(copy.inbound.map((l) => l.channel.id)).toEqual(['c-in']);
    expect(
      copy.outbound.map((l) => [l.channel.id, l.toPartner?.id, l.envelopeProfile?.id]),
    ).toEqual([['c-out', 'p-globex', 'e-1']]);
    expect(copy.inbound[0]).not.toHaveProperty('id');
    expect(copy.outbound[0]).not.toHaveProperty('id');
    expect(copy.outbound[0]?.mergePolicy).toEqual({ kind: 'window', windowSeconds: 300 });
    // A deep copy: editing the clone never edits the source.
    (copy.outbound[0]?.mergePolicy as { windowSeconds: number }).windowSeconds = 1;
    expect(route.outbound[0]?.mergePolicy).toEqual({ kind: 'window', windowSeconds: 300 });
  });
});

describe('WP-827 archived items are not cloned (WP-822)', () => {
  it('REQ-WEB-012 REQ-API-012 a leg on an archived channel or partner is left out of the copy', () => {
    const [inLeg] = route.inbound;
    const [outLeg] = route.outbound;
    if (!inLeg || !outLeg) throw new Error('fixture legs');
    const archived = '2026-12-01T00:00:00Z';
    const source = {
      ...route,
      inbound: [
        inLeg,
        { ...inLeg, channel: { ...inLeg.channel, archivedAt: archived } },
        { ...inLeg, fixedFromPartner: { id: 'p-old', archivedAt: archived } },
      ],
      outbound: [outLeg, { ...outLeg, toPartner: { id: 'p-old', archivedAt: archived } }],
    };
    const copy = copyRoute(source);
    expect(copy.inbound).toHaveLength(1);
    expect(copy.outbound).toHaveLength(1);
    expect(archivedLegCount(source)).toBe(3);
    expect(archivedLegCount(route)).toBe(0);
  });
});

// A JSON Schema with write-only fields and a value that fits it; every write-only value carries
// the marker, so "no write-only field survives" is "the marker is nowhere in the result".
const MARK = 'WRITE-ONLY-VALUE';
type Pair = { schema: JsonSchema; value: unknown };
const key = fc.stringMatching(/^[a-z]{1,6}$/);
const leaf: fc.Arbitrary<Pair> = fc.oneof(
  fc.string().map((s) => ({ schema: { type: 'string' }, value: s.replaceAll(MARK, '') })),
  fc.integer().map((n) => ({ schema: { type: 'integer' }, value: n })),
  fc.constant({ schema: { type: 'string', writeOnly: true }, value: MARK }),
);
const pairs = fc.letrec<{ node: Pair }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    leaf,
    fc.dictionary(key, tie('node'), { maxKeys: 4 }).map((props) => ({
      schema: {
        type: 'object',
        properties: Object.fromEntries(Object.entries(props).map(([k, p]) => [k, p.schema])),
      },
      value: Object.fromEntries(Object.entries(props).map(([k, p]) => [k, p.value])),
    })),
    fc.array(tie('node'), { maxLength: 3 }).map((options) => {
      // A union: the value is an object that fits each option's properties.
      const value = Object.assign({}, ...options.map((o) => (isObject(o.value) ? o.value : {})));
      return { schema: { oneOf: options.map((o) => o.schema) }, value };
    }),
    tie('node').map((item) => ({
      schema: { type: 'array', items: item.schema },
      value: [item.value, item.value],
    })),
    tie('node').map((item) => ({
      schema: { type: 'object', additionalProperties: item.schema },
      value: { extra: item.value },
    })),
  ),
})).node;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

describe('WP-827 property tests (AC4)', () => {
  it('REQ-CH-004 AC4 for any schema and settings object, no write-only field survives', () => {
    fc.assert(
      fc.property(pairs, ({ schema, value }) => {
        expect(JSON.stringify(withoutWriteOnly(schema, value) ?? null)).not.toContain(MARK);
      }),
      { numRuns: 300 },
    );
  });

  it('REQ-CH-004 AC4 for any settings object on a real channel form, no secret or cleared field survives', () => {
    const forms = schemas.channels;
    const anyValue = fc.jsonValue({ maxDepth: 3 });
    fc.assert(
      fc.property(
        fc.constantFrom(...forms),
        fc.dictionary(key, anyValue, { maxKeys: 5 }),
        fc.constantFrom(...CLONE_CLEARED_SETTINGS),
        anyValue,
        (form, extra, cleared, v) => {
          // Every known property, every secret field name and a cleared name nested in a union.
          const settings: Record<string, unknown> = {
            ...extra,
            [cleared]: v,
            nested: { [cleared]: v },
          };
          for (const name of Object.keys(form.settings.properties ?? {})) settings[name] ??= v;
          for (const f of form.secretFields) settings[f.name] = MARK;
          const form2 = {
            ...form,
            settings: {
              ...form.settings,
              properties: {
                ...form.settings.properties,
                apiToken: { type: 'string', writeOnly: true } as JsonSchema,
              },
            },
          };
          settings.apiToken = MARK;
          const copy = copyChannel({ ...sftp, type: form.type, settings }, form2);
          const text = JSON.stringify(copy);
          expect(text).not.toContain(MARK);
          const visit = (node: unknown): void => {
            if (Array.isArray(node)) {
              for (const child of node) visit(child);
              return;
            }
            if (!isObject(node)) return;
            for (const [k, child] of Object.entries(node)) {
              expect(CLONE_CLEARED_SETTINGS.has(k)).toBe(false);
              visit(child);
            }
          };
          visit(copy.settings);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('REQ-CH-004 AC4 a write-only union option or a write-only root drops the value', () => {
    expect(withoutWriteOnly({ writeOnly: true }, 'x')).toBeUndefined();
    expect(
      withoutWriteOnly({ oneOf: [{ type: 'string' }, { type: 'string', writeOnly: true }] }, 's'),
    ).toBeUndefined();
    expect(withoutWriteOnly(undefined, { a: 1 })).toEqual({ a: 1 });
    expect(withoutWriteOnly({ type: 'array', items: { writeOnly: true } }, ['a', 'b'])).toEqual([]);
  });
});
