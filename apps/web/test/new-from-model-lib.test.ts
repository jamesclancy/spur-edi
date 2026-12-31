// WP-828: the "new partner from a model partner" flow's pure parts and step runner, with mocked
// mutations and failure injection (REQ-WEB-012, REQ-CH-004, REQ-API-012, Q-968).
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import {
  channelFields,
  type Discovery,
  discover,
  initialInputs,
  type ModelChannel,
  type ModelPartner,
  type ModelRule,
  planSteps,
  profileFields,
  ruleChecks,
  secretHandOff,
  stepRequest,
} from '../src/lib/config/new-from-model';
import {
  archiveCreated,
  archiveTargets,
  loadProgress,
  type Progress,
  progressKey,
  progressProblem,
  runSteps,
  type Send,
  saveProgress,
  verifyProgress,
} from '../src/lib/config/new-from-model-runner';
import { buildFormSchemas } from '../src/lib/form-schemas';
import { operationName } from '../src/lib/graphql';
import type { RouteRow } from '../src/lib/routing-forms';

const forms = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});
const schemas = { partner: forms.partner, channels: forms.channels };

const model: ModelPartner = {
  id: 'p-model',
  code: 'GLOBEX',
  name: 'Globex',
  isSelf: false,
  active: true,
  archivedAt: null,
  ackSlaMinutes: 90,
  attributes: { duplicateControlNumberPolicy: 'warn' },
  identifiers: [{ standard: 'edifact', qualifier: '14', value: '4000000000002' }],
  groups: [{ id: 'g-retail', code: 'RETAIL', name: 'Retail' }],
  envelopeProfiles: [
    {
      id: 'e-1',
      editype: 'EDIFACT',
      settings: {
        editype: 'edifact',
        syntaxIdentifier: 'UNOC',
        recipient: { id: 'GLOBEX', qualifier: '14' },
      },
      archivedAt: null,
    },
    {
      id: 'e-old',
      editype: 'X12',
      settings: { editype: 'x12' },
      archivedAt: '2026-01-01T00:00:00Z',
    },
  ],
};

const channel = (over: Partial<ModelChannel>): ModelChannel => ({
  id: 'c-x',
  code: 'X',
  name: 'X',
  direction: 'IN',
  type: 'sftp',
  settings: {},
  hasSecret: true,
  scheduleCron: null,
  timezone: null,
  filenameTemplate: null,
  archive: false,
  active: true,
  archivedAt: null,
  lastSuccessAt: null,
  ...over,
});

const sftpIn = channel({
  id: 'c-in',
  code: 'SFTP-IN',
  settings: {
    host: 'sftp.globex.test',
    port: 22,
    username: 'acme',
    hostKeys: ['SHA256:abc'],
    inboundPath: '/out',
    password: 'never-stored',
  },
  scheduleCron: '*/5 * * * *',
});
const as2Out = channel({
  id: 'c-out',
  code: 'AS2-OUT',
  direction: 'OUT',
  type: 'as2',
  settings: { connectorId: 'c-1', localProfileId: 'l', partnerProfileId: 'p' },
});
const unused = channel({ id: 'c-unused', code: 'UNUSED' });

const route: RouteRow = {
  id: 'r-1',
  code: 'GLOBEX-ORDERS',
  name: 'Globex orders',
  mode: 'TRANSLATE',
  active: true,
  archivedAt: null,
  settings: {},
  inbound: [
    {
      id: 'ri-1',
      channel: {
        id: 'c-in',
        code: 'SFTP-IN',
        scheduleCron: null,
        timezone: null,
        archivedAt: null,
      },
      editype: null,
      messageType: null,
      fixedFromPartner: { id: 'p-model', archivedAt: null },
      fixedToPartner: null,
      unknownPartnerPolicy: 'ERROR',
      seq: 0,
    },
  ],
  outbound: [
    {
      id: 'ro-1',
      channel: { id: 'c-out', code: 'AS2-OUT', archivedAt: null },
      editype: 'X12',
      messageType: '850',
      toPartner: { id: 'p-model', archivedAt: null },
      toGroup: null,
      testIndicator: false,
      envelopeProfile: { id: 'e-1' },
      mergePolicy: { kind: 'none' },
      seq: 0,
    },
  ],
};
const otherRoute: RouteRow = { ...route, id: 'r-2', code: 'OTHER', inbound: [], outbound: [] };

const rule = (over: Partial<ModelRule>): ModelRule => ({
  id: 'f-x',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS',
  alt: '',
  priority: 0,
  active: true,
  archivedAt: null,
  fromPartner: null,
  fromGroup: null,
  toPartner: null,
  toGroup: null,
  mapping: { id: 'm-1' },
  pinnedVersion: null,
  ...over,
});
const direct = rule({
  id: 'f-direct',
  fromPartner: { id: 'p-model' },
  pinnedVersion: { id: 'mv-1' },
});
const viaGroup = rule({ id: 'f-group', fromGroup: { id: 'g-retail' } });
const anyone = rule({ id: 'f-any' });
const archivedRule = rule({
  id: 'f-old',
  fromPartner: { id: 'p-model' },
  archivedAt: '2026-01-01',
});

const d: Discovery = discover(model, {
  routes: [route, otherRoute],
  channels: [sftpIn, as2Out, unused],
  rules: [direct, viaGroup, anyone, archivedRule],
});

function filled(): Progress['inputs'] {
  const inputs = initialInputs(d, forms.channels);
  inputs.partner.code = 'NEWCO';
  inputs.partner.name = 'New Co';
  inputs.partner.identifiers = [{ standard: 'edifact', qualifier: '14', value: '4000000000099' }];
  inputs.profiles['e-1'] = { 'recipient.id': 'NEWCO' };
  inputs.channels['c-in'] = {
    copy: true,
    code: 'NEWCO-IN',
    name: 'NewCo inbox',
    settings: {
      host: 'sftp.newco.test',
      username: 'acme2',
      hostKeys: 'SHA256:k1\nSHA256:k2',
      inboundPath: '/in',
    },
  };
  inputs.channels['c-out'] = { copy: false, code: '', name: '', settings: {} };
  inputs.routes['r-1'] = { code: 'NEWCO-ORDERS', name: 'NewCo orders' };
  return inputs;
}

type Ref = { id: string } | null;
const ref = (id: unknown): Ref => (typeof id === 'string' ? { id } : null);

/** A third partner of the tenant with a profile, channel, route and rule of its own. */
const third = {
  id: 'p-third',
  code: 'THIRD',
  isSelf: false,
  envelopeProfiles: [{ id: 'e-third', editype: 'EDIFACT', settings: {}, archivedAt: null }],
};
const thirdChannel = channel({ id: 'c-third', code: 'THIRD-IN' });
const thirdRoute: RouteRow = {
  ...route,
  id: 'r-third',
  code: 'THIRD-ORDERS',
  outbound: route.outbound.map((l) => ({ ...l, toPartner: { id: 'p-third', archivedAt: null } })),
};
const thirdRule = rule({ id: 'f-third', fromPartner: { id: 'p-third' } });

/**
 * A mocked API over a small world: the model's items, a third partner's, and what the flow makes.
 * Mutations answer with a new id or the injected failure; the config queries read the world.
 */
function mockApi(fail: (op: string, n: number) => boolean = () => false) {
  const calls: { op: string; variables: Record<string, unknown> }[] = [];
  const partners = new Map<string, Record<string, unknown>>([
    ['p-model', { ...model }],
    ['p-third', { ...third, envelopeProfiles: [...third.envelopeProfiles] }],
  ]);
  const channels: ModelChannel[] = [sftpIn, as2Out, unused, thirdChannel];
  const routes: RouteRow[] = [route, otherRoute, thirdRoute];
  const rules: ModelRule[] = [direct, viaGroup, anyone, thirdRule];
  const payloadField: Record<string, [string, string]> = {
    UpsertPartner: ['upsertPartner', 'partner'],
    UpsertEnvelopeProfile: ['upsertEnvelopeProfile', 'envelopeProfile'],
    UpsertChannel: ['upsertChannel', 'channel'],
    UpsertRoute: ['upsertRoute', 'route'],
    UpsertTranslationRule: ['upsertTranslationRule', 'translationRule'],
  };
  type In = Record<string, unknown> & { [k: string]: never | unknown };
  const record = (op: string, id: string, input: In) => {
    if (op === 'UpsertPartner') {
      const old = partners.get(String(input.id)) ?? { envelopeProfiles: [] };
      partners.set(id, { ...old, id, code: input.code, isSelf: false });
    } else if (op === 'UpsertEnvelopeProfile') {
      const p = partners.get(String(input.partnerId)) as { envelopeProfiles: unknown[] };
      p.envelopeProfiles.push({ id, editype: input.editype, settings: {}, archivedAt: null });
    } else if (op === 'UpsertChannel') {
      const { code, type, direction } = input as Record<string, string>;
      channels.push(channel({ id, code, type, direction: direction as 'IN' }));
    } else if (op === 'UpsertRoute') {
      const legs = (k: string) => input[k] as Record<string, unknown>[];
      routes.push({
        ...otherRoute,
        id,
        code: String(input.code),
        inbound: legs('inbound').map((l) => ({
          ...route.inbound[0],
          fixedFromPartner: ref(l.fixedFromPartnerId) && {
            id: String(l.fixedFromPartnerId),
            archivedAt: null,
          },
          fixedToPartner: ref(l.fixedToPartnerId) && {
            id: String(l.fixedToPartnerId),
            archivedAt: null,
          },
        })) as RouteRow['inbound'],
        outbound: legs('outbound').map((l) => ({
          ...route.outbound[0],
          toPartner: ref(l.toPartnerId) && { id: String(l.toPartnerId), archivedAt: null },
        })) as RouteRow['outbound'],
      });
    } else if (op === 'UpsertTranslationRule') {
      rules.push(
        rule({
          id,
          fromEditype: input.fromEditype as ModelRule['fromEditype'],
          fromMessageType: String(input.fromMessageType),
          alt: String(input.alt ?? ''),
          fromPartner: ref(input.fromPartnerId),
          toPartner: ref(input.toPartnerId),
          fromGroup: ref(input.fromGroupId),
          toGroup: ref(input.toGroupId),
        }),
      );
    }
  };
  const send = (async (doc: { toString(): string }, variables: Record<string, unknown>) => {
    const op = operationName(doc) ?? '?';
    calls.push({ op, variables });
    const n = calls.filter((c) => c.op === op).length;
    if (op === 'ConfigPartner') return { partner: partners.get(String(variables.id)) ?? null };
    if (op === 'ConfigChannels') return { channels, egressAddresses: [] };
    if (op === 'ConfigRoutes') return { routes };
    if (op === 'ConfigTranslationRules') return { translationRules: rules };
    if (op === 'ArchiveConfigItem') {
      const errors = fail(op, n) ? [{ field: null, code: 'IN_USE', message: 'In use' }] : [];
      return { archiveConfigItem: { errors } };
    }
    const [mutation, item] = payloadField[op] ?? ['?', '?'];
    if (fail(op, n)) {
      return {
        [mutation]: {
          [item]: null,
          errors: [
            {
              field: ['input', 'settings', 'host'],
              code: 'FIELD_INVALID',
              message: 'Unreachable host',
            },
          ],
        },
      };
    }
    const input = variables.input as In;
    // An update answers with the item it updated, as the API does.
    const id = typeof input.id === 'string' ? input.id : `${op}-${n}`;
    record(op, id, input);
    return { [mutation]: { [item]: { id }, errors: [] } };
  }) as unknown as Send;
  /** The writes and archives sent, without the reads. */
  const writes = () => calls.filter((c) => !c.op.startsWith('Config')).map((c) => c.op);
  return { calls, send, writes, rules };
}

const start = (): Progress => ({ version: 1, modelId: model.id, inputs: filled(), created: {} });

async function run(progress: Progress, send: Send, saved: string[] = [], dd: Discovery = d) {
  const steps = planSteps(dd, progress.inputs);
  return runSteps({
    discovery: dd,
    steps,
    progress,
    request: (step, created) => stepRequest(step, dd, progress.inputs, created, schemas),
    send,
    save: (p) => saved.push(JSON.stringify(p)),
  });
}

describe('WP-828 discovery and plan', () => {
  it('WP-828 deliverable 1 finds the profile, the routes and channels that name the model, and its rules', () => {
    expect(d.profiles.map((p) => p.id)).toEqual(['e-1']);
    expect(d.routes.map((r) => r.id)).toEqual(['r-1']);
    expect(d.channels.map((c) => c.id)).toEqual(['c-in', 'c-out']);
    expect(d.rules.map((r) => r.id)).toEqual(['f-direct']);
    expect(d.groupRules.map((r) => r.id)).toEqual(['f-group']);
  });

  it('WP-828 deliverable 2 the review clears codes, names, identifier values and partner fields', () => {
    const inputs = initialInputs(d, forms.channels);
    expect(inputs.partner).toEqual({
      code: '',
      name: '',
      identifiers: [{ standard: 'edifact', qualifier: '14', value: '' }],
    });
    expect(inputs.profiles['e-1']).toEqual({ 'recipient.id': '' });
    expect(Object.keys(inputs.channels['c-in']?.settings ?? {})).toEqual([
      'host',
      'username',
      'hostKeys',
      'inboundPath',
    ]);
    expect(channelFields(sftpIn).map((f) => f.kind)).toEqual(['text', 'text', 'list', 'text']);
    expect(profileFields({ receiverId: 7 })).toEqual([{ path: 'receiverId', kind: 'number' }]);
  });

  it('WP-828 deliverable 3 runs in the fixed order and skips a reused channel', () => {
    expect(planSteps(d, filled()).map((s) => s.key)).toEqual([
      'partner',
      'identifiers',
      'profile:e-1',
      'channel:c-in',
      'route:r-1',
      'rule:f-direct',
    ]);
    const none = { ...filled(), partner: { code: 'A', name: 'A', identifiers: [] } };
    expect(planSteps(d, none).map((s) => s.kind)).not.toContain('identifiers');
  });
});

describe('WP-828 step inputs', () => {
  const inputs = filled();
  const created = { partner: 'p-new', 'profile:e-1': 'e-new', 'channel:c-in': 'c-new' };
  const req = (key: string) => {
    const step = planSteps(d, inputs).find((s) => s.key === key);
    if (!step) throw new Error(key);
    return stepRequest(step, d, inputs, created, schemas);
  };

  it('WP-828 REQ-WEB-012 the partner copies the model with the entered code and name', () => {
    expect(req('partner').input).toEqual({
      code: 'NEWCO',
      name: 'New Co',
      isSelf: false,
      active: true,
      ackSlaMinutes: 90,
      attributes: { duplicateControlNumberPolicy: 'warn' },
    });
    expect(req('identifiers').input).toEqual({
      id: 'p-new',
      code: 'NEWCO',
      name: 'New Co',
      identifiers: [{ standard: 'edifact', qualifier: '14', value: '4000000000099' }],
    });
  });

  it('WP-828 the profile belongs to the new partner with its own recipient', () => {
    expect(req('profile:e-1').input).toEqual({
      partnerId: 'p-new',
      editype: 'EDIFACT',
      settings: {
        editype: 'edifact',
        syntaxIdentifier: 'UNOC',
        recipient: { id: 'NEWCO', qualifier: '14' },
      },
    });
  });

  it('WP-828 REQ-CH-004 the channel takes the entered host, user and paths and never a secret', () => {
    const input = req('channel:c-in').input as { settings: Record<string, unknown>; code: string };
    expect(input.code).toBe('NEWCO-IN');
    expect(input.settings).toEqual({
      host: 'sftp.newco.test',
      port: 22,
      username: 'acme2',
      hostKeys: ['SHA256:k1', 'SHA256:k2'],
      inboundPath: '/in',
    });
  });

  it('WP-828 the route points at the new partner, copied channel and profile; a reused channel stays', () => {
    const input = req('route:r-1').input as {
      inbound: { channelId: string; fixedFromPartnerId: string | null }[];
      outbound: {
        channelId: string;
        toPartnerId: string | null;
        envelopeProfileId: string | null;
      }[];
      code: string;
    };
    expect(input.code).toBe('NEWCO-ORDERS');
    expect(input.inbound[0]).toMatchObject({ channelId: 'c-new', fixedFromPartnerId: 'p-new' });
    expect(input.outbound[0]).toMatchObject({
      channelId: 'c-out',
      toPartnerId: 'p-new',
      envelopeProfileId: 'e-new',
    });
  });

  it('WP-828 REQ-PRT-010 the rule names the new partner in place of the model', () => {
    expect(req('rule:f-direct').input).toMatchObject({
      fromPartnerId: 'p-new',
      toPartnerId: null,
      mappingId: 'm-1',
      pinnedVersionId: 'mv-1',
    });
  });

  it('WP-828 an empty entered value leaves the cleared field out', () => {
    const blank = { ...inputs, profiles: { 'e-1': { 'recipient.id': '' } } };
    const step = planSteps(d, blank).find((s) => s.kind === 'profile');
    if (!step) throw new Error('no profile step');
    const { settings } = stepRequest(step, d, blank, created, schemas).input as {
      settings: unknown;
    };
    expect(settings).toEqual({
      editype: 'edifact',
      syntaxIdentifier: 'UNOC',
      recipient: { qualifier: '14' },
    });
  });
});

describe('WP-828 step runner', () => {
  it('WP-828 AC2 a failure at the channel step keeps partner and profile, and Retry continues there', async () => {
    const api = mockApi((op, n) => op === 'UpsertChannel' && n === 1);
    const failed = await run(start(), api.send);
    expect(Object.keys(failed.created)).toEqual(['partner', 'identifiers', 'profile:e-1']);
    expect(failed.failed).toEqual({
      step: 'channel:c-in',
      errors: [
        {
          field: ['input', 'settings', 'host'],
          code: 'FIELD_INVALID',
          message: 'Unreachable host',
        },
      ],
    });
    const done = await run(failed, api.send);
    expect(done.failed).toBeUndefined();
    expect(api.writes()).toEqual([
      'UpsertPartner',
      'UpsertPartner',
      'UpsertEnvelopeProfile',
      'UpsertChannel',
      'UpsertChannel',
      'UpsertRoute',
      'UpsertTranslationRule',
    ]);
    expect(Object.keys(done.created)).toHaveLength(6);
  });

  it('WP-828 AC2 a request that throws is shown as the step error', async () => {
    const send = (async () => {
      throw new Error('Network down');
    }) as unknown as Send;
    const out = await run(start(), send);
    expect(out.failed).toEqual({
      step: 'partner',
      errors: [{ field: null, code: 'REQUEST_FAILED', message: 'Network down' }],
    });
  });

  it('WP-828 a payload without errors and without an item is a failure', async () => {
    const send = (async () => ({
      upsertPartner: { partner: null, errors: [] },
    })) as unknown as Send;
    expect((await run(start(), send)).failed?.errors[0]?.code).toBe('INTERNAL');
  });

  it('WP-828 AC3 archive takes the created items last made first and clears the progress', async () => {
    const api = mockApi();
    const done = await run(start(), api.send);
    expect(archiveTargets(done.created).map((t) => t.kind)).toEqual([
      'TRANSLATION_RULE',
      'ROUTE',
      'CHANNEL',
      'ENVELOPE_PROFILE',
      'PARTNER',
    ]);
    const out = await archiveCreated({
      discovery: d,
      progress: done,
      send: api.send,
      save: () => {},
    });
    expect(out).toEqual({});
    expect(api.calls.filter((c) => c.op === 'ArchiveConfigItem')).toHaveLength(5);
  });

  it('WP-828 AC3 a refused archive keeps what is left and returns the error', async () => {
    const api = mockApi((op, n) => op === 'ArchiveConfigItem' && n === 2);
    const done = await run(start(), api.send);
    const saved: Progress[] = [];
    const out = await archiveCreated({
      discovery: d,
      progress: done,
      send: api.send,
      save: (p) => saved.push(p),
    });
    expect(out.errors?.[0]?.code).toBe('IN_USE');
    expect(Object.keys(out.progress?.created ?? {})).toEqual([
      'partner',
      'identifiers',
      'profile:e-1',
      'channel:c-in',
      'route:r-1',
    ]);
    expect(saved).toHaveLength(1);
    const thrown = (async () => {
      throw new Error('offline');
    }) as unknown as Send;
    const offline = await archiveCreated({
      discovery: d,
      progress: done,
      send: thrown,
      save: () => {},
    });
    expect(offline.errors?.[0]?.message).toBe('offline');
  });
});

describe('WP-828 progress store', () => {
  const memory = () => {
    const items = new Map<string, string>();
    return {
      items,
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
    };
  };

  it('WP-828 deliverable 3 progress is keyed by user and tenant and reads back', () => {
    const storage = memory();
    const key = progressKey('u-1', 'acme');
    expect(key).toContain('u-1');
    expect(key).toContain('acme');
    saveProgress(storage, key, start(), d, schemas);
    expect(loadProgress(storage, key)?.inputs.partner.code).toBe('NEWCO');
    expect(loadProgress(storage, progressKey('u-2', 'acme'))).toBeUndefined();
    storage.setItem(key, '{not json');
    expect(loadProgress(storage, key)).toBeUndefined();
    storage.setItem(key, JSON.stringify({ version: 2 }));
    expect(loadProgress(storage, key)).toBeUndefined();
  });

  it('WP-828 AC4 the stored value never holds a secret or a write-only field', async () => {
    const secretNames = ['password', 'privateKey', 'passphrase', 'token', 'apiKey'];
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(
          fc.constantFrom(...secretNames, 'host', 'username', 'note'),
          fc.string({ minLength: 1 }),
        ),
        fc.string({ minLength: 8 }).map((s) => `SECRET-${s}`),
        async (typed, secret) => {
          const settings = Object.fromEntries(
            [...secretNames, 'host', 'username'].map((k) => [k, k === 'host' ? 'h' : secret]),
          );
          const model2 = channel({
            id: 'c-in',
            settings: { ...settings, nested: { password: secret } },
          });
          const d2 = { ...d, channels: [model2] };
          const progress = start();
          // Whatever lands in the inputs, including values typed under secret names.
          progress.inputs.channels['c-in'] = {
            copy: true,
            code: 'C',
            name: 'C',
            settings: Object.fromEntries(
              Object.entries(typed).map(([k, v]) => [k, secretNames.includes(k) ? secret : v]),
            ),
          };
          const storage = memory();
          saveProgress(storage, 'k', progress, d2, schemas);
          const stored = storage.getItem('k') ?? '';
          expect(stored).not.toContain(secret);
          for (const name of secretNames) expect(stored).not.toContain(`"${name}"`);
        },
      ),
    );
  });
});

describe('WP-828 hand-off and final check', () => {
  it('WP-828 AC5 deliverable 5 created channels with secret fields are handed to an Admin', async () => {
    const done = await run(start(), mockApi().send);
    expect(secretHandOff(d, done.inputs, done.created, forms.channels)).toEqual([
      {
        id: done.created['channel:c-in'],
        code: 'NEWCO-IN',
        fields: ['password', 'privateKey', 'passphrase'],
      },
    ]);
  });

  it('WP-828 deliverable 6 the check asks for the copied rule with the new partner as sender', async () => {
    const done = await run(start(), mockApi().send);
    expect(ruleChecks(d, done.created)).toEqual([
      {
        ruleId: done.created['rule:f-direct'],
        label: 'edifact ORDERS',
        input: {
          fromEditype: 'EDIFACT',
          fromMessageType: 'ORDERS',
          alt: '',
          fromPartnerId: done.created.partner,
          toPartnerId: null,
        },
      },
    ]);
    expect(ruleChecks(d, {})).toEqual([]);
  });
});

describe('WP-828 stored progress provenance', () => {
  /** A finished flow, and the same progress with `change` applied to its created ids. */
  async function finished(dd: Discovery = d) {
    const api = mockApi();
    const done = await run(start(), api.send, [], dd);
    const with_ = (change: Record<string, string>): Progress => ({
      ...done,
      created: { ...done.created, ...change },
    });
    return { api, done, with_ };
  }

  it('WP-828 AC4 the flow accepts the ids it made, and refuses each model item in their place', async () => {
    const { api, done, with_ } = await finished();
    expect(await verifyProgress(done, d, api.send)).toBeUndefined();
    const refusedWith = async (change: Record<string, string>) =>
      verifyProgress(with_(change), d, api.send);
    expect(await refusedWith({ partner: 'p-model', identifiers: 'p-model' })).toMatch(/model/);
    expect(await refusedWith({ 'profile:e-1': 'e-1' })).toMatch(/not an item this flow made/);
    expect(await refusedWith({ 'profile:e-1': 'e-old' })).toMatch(/not an item this flow made/);
    expect(await refusedWith({ 'channel:c-in': 'c-in' })).toMatch(/not an item this flow made/);
    expect(await refusedWith({ 'route:r-1': 'r-1' })).toMatch(/not an item this flow made/);
    expect(await refusedWith({ 'rule:f-direct': 'f-direct' })).toMatch(
      /not an item this flow made/,
    );
    expect(await refusedWith({ 'rule:f-direct': 'f-group' })).toMatch(/not an item this flow made/);
    expect(await refusedWith({ identifiers: 'p-third' })).toMatch(/identifiers/);
  });

  it('WP-828 AC4 unknown steps, stale steps and another model are refused from the shape alone', () => {
    const tampered = (created: Record<string, string>): Progress => ({ ...start(), created });
    expect(progressProblem(start(), d)).toBeUndefined();
    expect(progressProblem(tampered({ partner: 'p-new', 'grammar:g': 'g-1' }), d)).toMatch(
      /unknown/,
    );
    expect(progressProblem(tampered({ partner: 'p-new', 'route:r-gone': 'x' }), d)).toMatch(
      /no longer/,
    );
    expect(progressProblem(tampered({ 'route:r-1': 'x' }), d)).toMatch(/no partner/);
    expect(progressProblem({ ...start(), modelId: 'p-other' }, d)).toMatch(/another model/);
  });

  const thirdIds = {
    partner: 'p-third',
    identifiers: 'p-third',
    'profile:e-1': 'e-third',
    'channel:c-in': 'c-third',
    'route:r-1': 'r-third',
    'rule:f-direct': 'f-third',
  };

  it('WP-828 AC4 a third partner stored as the new one gets no write from the identifiers step', async () => {
    const api = mockApi();
    const out = await run({ ...start(), created: { partner: 'p-third' } }, api.send);
    expect(api.writes()).toEqual([]);
    expect(out.failed).toMatchObject({
      step: 'identifiers',
      errors: [{ code: 'PROGRESS_REFUSED' }],
    });
    const model = await run({ ...start(), created: { partner: 'p-model' } }, api.send);
    expect(model.failed?.errors[0]?.code).toBe('PROGRESS_REFUSED');
    expect(api.writes()).toEqual([]);
  });

  it('WP-828 AC3 AC4 archive never archives a third partner or its items', async () => {
    const api = mockApi();
    const saved: Progress[] = [];
    const out = await archiveCreated({
      discovery: d,
      progress: { ...start(), created: thirdIds },
      send: api.send,
      save: (p) => saved.push(p),
    });
    expect(api.writes()).toEqual([]);
    expect(out.errors?.[0]?.code).toBe('PROGRESS_REFUSED');
    expect(saved).toEqual([]);
    const model = await archiveCreated({
      discovery: d,
      progress: { ...start(), created: { partner: 'p-model', 'route:r-1': 'r-1' } },
      send: api.send,
      save: () => {},
    });
    expect(model.errors?.[0]?.code).toBe('PROGRESS_REFUSED');
    expect(api.writes()).toEqual([]);
  });

  it('WP-828 AC3 a copied rule that keeps a model group is accepted after a reload, and archived', async () => {
    const both = rule({
      id: 'f-both',
      fromPartner: { id: 'p-model' },
      toGroup: { id: 'g-retail' },
    });
    const all = { routes: [route, otherRoute], channels: [sftpIn, as2Out, unused] };
    const before = discover(model, { ...all, rules: [direct, viaGroup, both] });
    const api = mockApi();
    api.rules.push(both);
    const done = await run(start(), api.send, [], before);
    expect(done.created['rule:f-both']).toBeDefined();
    // The reload discovers again, and now finds the flow's own copy of f-both too.
    const after = discover(model, { ...all, rules: api.rules.filter((r) => r.id !== 'f-any') });
    expect(after.groupRules.map((r) => r.id)).toContain(done.created['rule:f-both']);
    expect(await verifyProgress(done, after, api.send)).toBeUndefined();
    expect(
      await archiveCreated({ discovery: after, progress: done, send: api.send, save: () => {} }),
    ).toEqual({});
    expect(api.writes().filter((op) => op === 'ArchiveConfigItem')).toHaveLength(6);
  });
});
