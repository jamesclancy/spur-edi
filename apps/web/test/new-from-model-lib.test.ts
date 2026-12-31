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

/** A mocked API: answers each mutation with a new id, or with the injected failure. */
function mockApi(fail: (op: string, n: number) => boolean = () => false) {
  const calls: { op: string; variables: Record<string, unknown> }[] = [];
  const payloadField: Record<string, [string, string]> = {
    UpsertPartner: ['upsertPartner', 'partner'],
    UpsertEnvelopeProfile: ['upsertEnvelopeProfile', 'envelopeProfile'],
    UpsertChannel: ['upsertChannel', 'channel'],
    UpsertRoute: ['upsertRoute', 'route'],
    UpsertTranslationRule: ['upsertTranslationRule', 'translationRule'],
  };
  const send = (async (doc: { toString(): string }, variables: Record<string, unknown>) => {
    const op = operationName(doc) ?? '?';
    calls.push({ op, variables });
    const n = calls.filter((c) => c.op === op).length;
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
    return { [mutation]: { [item]: { id: `${op}-${n}` }, errors: [] } };
  }) as unknown as Send;
  return { calls, send };
}

const start = (): Progress => ({ version: 1, modelId: model.id, inputs: filled(), created: {} });

async function run(progress: Progress, send: Send, saved: string[] = []) {
  const steps = planSteps(d, progress.inputs);
  return runSteps({
    discovery: d,
    steps,
    progress,
    request: (step, created) => stepRequest(step, d, progress.inputs, created, schemas),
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
    expect(api.calls.map((c) => c.op)).toEqual([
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
    const done = await run(start(), mockApi().send);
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

describe('WP-828 tampered progress', () => {
  const tampered = (created: Record<string, string>): Progress => ({ ...start(), created });

  it('WP-828 AC4 a stored id of a model item is refused, as is an unknown step kind', () => {
    expect(progressProblem(start(), d)).toBeUndefined();
    expect(progressProblem(tampered({ partner: 'p-model' }), d)).toMatch(/model/);
    expect(progressProblem(tampered({ partner: 'p-new', 'route:r-1': 'r-1' }), d)).toMatch(/model/);
    expect(progressProblem(tampered({ partner: 'p-new', 'channel:c-in': 'c-out' }), d)).toMatch(
      /model/,
    );
    expect(progressProblem(tampered({ partner: 'p-new', 'rule:f-x': 'f-group' }), d)).toMatch(
      /model/,
    );
    expect(progressProblem(tampered({ partner: 'p-new', 'profile:e-1': 'e-old' }), d)).toMatch(
      /model/,
    );
    expect(progressProblem(tampered({ partner: 'p-new', 'grammar:g': 'g-1' }), d)).toMatch(
      /unknown/,
    );
    expect(progressProblem({ ...start(), modelId: 'p-other' }, d)).toMatch(/model/);
  });

  it('WP-828 AC4 the identifiers step never writes to the model partner from a tampered value', async () => {
    const api = mockApi();
    const out = await run(tampered({ partner: 'p-model' }), api.send);
    expect(api.calls).toEqual([]);
    expect(out.failed?.errors[0]?.code).toBe('PROGRESS_REFUSED');
  });

  it('WP-828 AC3 AC4 archive never archives a model item from a tampered value', async () => {
    const api = mockApi();
    const saved: Progress[] = [];
    const out = await archiveCreated({
      discovery: d,
      progress: tampered({ partner: 'p-model', 'route:r-1': 'r-1' }),
      send: api.send,
      save: (p) => saved.push(p),
    });
    expect(api.calls).toEqual([]);
    expect(out.errors?.[0]?.code).toBe('PROGRESS_REFUSED');
    expect(saved).toEqual([]);
  });
});
