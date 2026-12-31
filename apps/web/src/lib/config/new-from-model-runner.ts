import type { FormUserError } from '@spur/ui';
import { z } from 'zod';
import type { ConfigKind } from '../../gql/graphql';
import { ArchiveConfigItemMutation } from '../archive-documents';
import {
  ConfigChannelsQuery,
  ConfigPartnerQuery,
  UpsertChannelMutation,
  UpsertEnvelopeProfileMutation,
  UpsertPartnerMutation,
} from '../config-documents';
import type { Document } from '../graphql';
import { ConfigRoutesQuery, UpsertRouteMutation } from '../routing-documents';
import { ConfigTranslationRulesQuery, UpsertTranslationRuleMutation } from '../rule-documents';
import {
  type Created,
  channelFields,
  type Discovery,
  type FlowInputs,
  type FlowSchemas,
  formFor,
  type Step,
  type StepKind,
  type StepRequest,
} from './new-from-model';

// The step runner of the "new partner from a model" flow (WP-828, deliverables 3 and 4): one
// mutation per step in the fixed order, progress kept in local storage after every step, retry
// from the failed step, and "archive what this flow created".

/** The flow's progress: the model, the review inputs and the ids made so far. Never a secret. */
export interface Progress {
  version: 1;
  modelId: string;
  inputs: FlowInputs;
  created: Record<string, string>;
  failed?: { step: string; errors: FormUserError[] };
}

/** Sends one typed operation for the current tenant. */
export type Send = <R, V>(doc: Document<R, V>, variables: V) => Promise<R>;

/** Where progress lives: `localStorage` in the browser. */
export type ProgressStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The progress key: one flow per user and tenant (Q-968). */
export const progressKey = (userId: string, tenant: string) =>
  `spur:new-partner-from-model:v1:${userId}:${tenant}`;

const values = z.record(z.string(), z.string());
const progressSchema = z.object({
  version: z.literal(1),
  modelId: z.string().min(1),
  inputs: z.object({
    partner: z.object({
      code: z.string(),
      name: z.string(),
      identifiers: z.array(
        z.object({ standard: z.string(), qualifier: z.string(), value: z.string() }),
      ),
    }),
    profiles: z.record(z.string(), values),
    channels: z.record(
      z.string(),
      z.object({ copy: z.boolean(), code: z.string(), name: z.string(), settings: values }),
    ),
    routes: z.record(z.string(), z.object({ code: z.string(), name: z.string() })),
  }),
  created: z.record(z.string(), z.string()),
  failed: z
    .object({
      step: z.string(),
      errors: z.array(
        z.object({
          field: z.array(z.string()).nullish(),
          code: z.string(),
          message: z.string(),
        }),
      ),
    })
    .optional(),
});

/** The stored progress, or undefined when there is none or it does not parse (validated, Zod). */
export function loadProgress(storage: ProgressStorage, key: string): Progress | undefined {
  const raw = storage.getItem(key);
  if (raw === null) return undefined;
  try {
    const parsed = progressSchema.safeParse(JSON.parse(raw));
    return parsed.success ? (parsed.data as Progress) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Progress as stored (AC4): channel values only for the host, user and path settings the review
 * asks for, which leaves out every write-only field and secret-named property (REQ-CH-004).
 */
export function storable(progress: Progress, d: Discovery, schemas: FlowSchemas): Progress {
  const channels = Object.fromEntries(
    Object.entries(progress.inputs.channels).map(([id, own]) => {
      const model = d.channels.find((c) => c.id === id);
      const allowed = new Set(
        model ? channelFields(model, formFor(schemas.channels, model)).map((f) => f.path) : [],
      );
      const settings = Object.fromEntries(
        Object.entries(own.settings).filter(([path]) => allowed.has(path)),
      );
      return [id, { copy: own.copy, code: own.code, name: own.name, settings }];
    }),
  );
  return { ...progress, inputs: { ...progress.inputs, channels } };
}

export function saveProgress(
  storage: ProgressStorage,
  key: string,
  progress: Progress,
  d: Discovery,
  schemas: FlowSchemas,
): void {
  storage.setItem(key, JSON.stringify(storable(progress, d, schemas)));
}

type Outcome = { id: string } | { errors: FormUserError[] };
type Payload = { errors: FormUserError[] } & Record<string, unknown>;

const outcome = (payload: Payload, field: string): Outcome => {
  const item = payload[field] as { id: string } | null | undefined;
  if (payload.errors.length === 0 && item) return { id: item.id };
  return {
    errors:
      payload.errors.length > 0
        ? payload.errors
        : [{ field: null, code: 'INTERNAL', message: 'The API returned no item' }],
  };
};

/** Sends one step's mutation. */
export async function sendStep(request: StepRequest, send: Send): Promise<Outcome> {
  switch (request.kind) {
    case 'partner':
    case 'identifiers':
      return outcome(
        (await send(UpsertPartnerMutation, { input: request.input })).upsertPartner,
        'partner',
      );
    case 'profile':
      return outcome(
        (await send(UpsertEnvelopeProfileMutation, { input: request.input })).upsertEnvelopeProfile,
        'envelopeProfile',
      );
    case 'channel':
      return outcome(
        (await send(UpsertChannelMutation, { input: request.input })).upsertChannel,
        'channel',
      );
    case 'route':
      return outcome(
        (await send(UpsertRouteMutation, { input: request.input })).upsertRoute,
        'route',
      );
    case 'rule':
      return outcome(
        (await send(UpsertTranslationRuleMutation, { input: request.input })).upsertTranslationRule,
        'translationRule',
      );
  }
}

const STEP_KINDS: ReadonlySet<string> = new Set<StepKind>([
  'partner',
  'identifiers',
  'profile',
  'channel',
  'route',
  'rule',
]);

const sourceOf = (key: string) => key.slice(key.indexOf(':') + 1);

/**
 * Why stored progress cannot be used, judged from its shape alone: another model's progress, an
 * unknown step kind, a step whose model item the discovery no longer has, or a partner that is
 * the model itself. `verifyProgress` adds the check against the API.
 */
export function progressProblem(progress: Progress, d: Discovery): string | undefined {
  if (progress.modelId !== d.model.id) return 'it belongs to another model partner';
  const sources: Record<string, readonly { id: string }[]> = {
    profile: d.profiles,
    channel: d.channels,
    route: d.routes,
    rule: d.rules,
  };
  const { created } = progress;
  for (const key of Object.keys(created)) {
    const kind = key.split(':')[0] ?? '';
    if (!STEP_KINDS.has(kind)) return `it has an unknown step ${key}`;
    const list = sources[kind];
    if (list && !list.some((x) => x.id === sourceOf(key))) {
      return `the model partner no longer has the item of step ${key}`;
    }
  }
  if (created.partner === d.model.id) return 'its partner is the model partner';
  if (created.partner === undefined && Object.keys(created).length > 0) {
    return 'it has items but no partner';
  }
  if (created.identifiers !== undefined && created.identifiers !== created.partner) {
    return 'its identifiers step names another partner';
  }
  return undefined;
}

const namesPartner = (id: string, ...refs: ({ id: string } | null | undefined)[]) =>
  refs.some((r) => r?.id === id);

/**
 * Proves, through the API, that every stored id is an item this flow made from these inputs
 * (provenance, not a list of forbidden ids): the partner has the entered code; each profile is
 * one of that partner's, of the model profile's editype; each channel has the entered code and
 * the model channel's type and direction; each route has the entered code and a leg naming the
 * partner; each rule names the partner where the model rule names the model, with the same
 * message. Anything else is refused, so a stale or edited value never leads to a write or an
 * archive of another item. Returns the reason, or undefined.
 */
export async function verifyProgress(
  progress: Progress,
  d: Discovery,
  send: Send,
): Promise<string | undefined> {
  const shape = progressProblem(progress, d);
  if (shape !== undefined) return shape;
  const { created, inputs } = progress;
  const partnerId = created.partner;
  if (partnerId === undefined) return undefined;
  const kinds = new Set(Object.keys(created).map((k) => k.split(':')[0]));
  const [partner, channels, routes, rules] = await Promise.all([
    send(ConfigPartnerQuery, { id: partnerId }),
    kinds.has('channel') ? send(ConfigChannelsQuery, { includeArchived: true }) : undefined,
    kinds.has('route') ? send(ConfigRoutesQuery, { includeArchived: true }) : undefined,
    kinds.has('rule') ? send(ConfigTranslationRulesQuery, { includeArchived: true }) : undefined,
  ]);
  const made = partner.partner;
  if (!made || made.isSelf || made.code !== inputs.partner.code) {
    return 'its partner is not the one this flow made';
  }
  const notMine = (key: string) => `${key} is not an item this flow made`;
  for (const [key, id] of Object.entries(created)) {
    const kind = key.split(':')[0];
    const source = sourceOf(key);
    if (kind === 'profile') {
      const model = d.profiles.find((p) => p.id === source);
      const p = made.envelopeProfiles.find((x) => x.id === id);
      if (!p || p.editype !== model?.editype) return notMine(key);
    } else if (kind === 'channel') {
      const model = d.channels.find((c) => c.id === source);
      const c = channels?.channels.find((x) => x.id === id);
      const own = inputs.channels[source];
      if (!c || !model || !own?.copy || c.code !== own.code) return notMine(key);
      if (c.type !== model.type || c.direction !== model.direction) return notMine(key);
    } else if (kind === 'route') {
      const r = routes?.routes.find((x) => x.id === id);
      const legs = r
        ? [
            ...r.inbound.flatMap((l) => [l.fixedFromPartner, l.fixedToPartner]),
            ...r.outbound.map((l) => l.toPartner),
          ]
        : [];
      if (!r || r.code !== inputs.routes[source]?.code || !namesPartner(partnerId, ...legs)) {
        return notMine(key);
      }
    } else if (kind === 'rule') {
      const model = d.rules.find((r) => r.id === source);
      const r = rules?.translationRules.find((x) => x.id === id);
      if (!r || !model) return notMine(key);
      const same = (mine: { id: string } | null, theirs: { id: string } | null) =>
        theirs?.id === d.model.id ? mine?.id === partnerId : mine?.id !== partnerId;
      const message =
        r.fromEditype === model.fromEditype &&
        r.fromMessageType === model.fromMessageType &&
        r.alt === model.alt;
      if (
        !message ||
        !same(r.fromPartner, model.fromPartner) ||
        !same(r.toPartner, model.toPartner)
      ) {
        return notMine(key);
      }
    }
  }
  return undefined;
}

/** `verifyProgress`, with a failed request as its error. */
async function check(
  progress: Progress,
  d: Discovery,
  send: Send,
): Promise<FormUserError[] | undefined> {
  try {
    const problem = await verifyProgress(progress, d, send);
    return problem === undefined ? undefined : refused(problem);
  } catch (error) {
    return failure(error);
  }
}

const refused = (reason: string): FormUserError[] => [
  {
    field: null,
    code: 'PROGRESS_REFUSED',
    message: `The saved progress cannot be used: ${reason}`,
  },
];

const failure = (error: unknown): FormUserError[] => [
  {
    field: null,
    code: 'REQUEST_FAILED',
    message: error instanceof Error ? error.message : 'The request failed',
  },
];

/**
 * Runs the steps not done yet, in order, and stops at the first failure (AC2). A step with an id
 * in `created` is never sent again, so a retry does not duplicate earlier items. Before every
 * write the stored ids are checked (`verifyProgress`); a refusal sends nothing. `save` is called
 * after every step.
 */
export async function runSteps(opts: {
  discovery: Discovery;
  steps: readonly Step[];
  progress: Progress;
  request: (step: Step, created: Created) => StepRequest;
  send: Send;
  save: (progress: Progress) => void;
  onStep?: (step: Step) => void;
}): Promise<Progress> {
  let progress: Progress = { ...opts.progress, failed: undefined };
  for (const step of opts.steps) {
    if (progress.created[step.key] !== undefined) continue;
    const errors = await check(progress, opts.discovery, opts.send);
    if (errors !== undefined) return { ...progress, failed: { step: step.key, errors } };
    opts.onStep?.(step);
    let result: Outcome;
    try {
      result = await sendStep(opts.request(step, progress.created), opts.send);
    } catch (error) {
      result = { errors: failure(error) };
    }
    if ('errors' in result) {
      progress = { ...progress, failed: { step: step.key, errors: result.errors } };
      opts.save(progress);
      return progress;
    }
    progress = { ...progress, created: { ...progress.created, [step.key]: result.id } };
    opts.save(progress);
  }
  return progress;
}

/** Archivable kinds in the order the flow makes them; `identifiers` makes no item of its own. */
const ARCHIVE_ORDER: readonly [StepKind, ConfigKind][] = [
  ['partner', 'PARTNER'],
  ['profile', 'ENVELOPE_PROFILE'],
  ['channel', 'CHANNEL'],
  ['route', 'ROUTE'],
  ['rule', 'TRANSLATION_RULE'],
];

/**
 * The items to archive, last made first, so nothing is still referred to when archived. Read
 * from the step keys alone, so it works without the model (which may have changed since).
 */
export function archiveTargets(created: Created): { key: string; kind: ConfigKind; id: string }[] {
  return ARCHIVE_ORDER.flatMap(([step, kind]) =>
    Object.entries(created)
      .filter(([key]) => key.split(':')[0] === step)
      .map(([key, id]) => ({ key, kind, id })),
  ).reverse();
}

/**
 * "Archive what this flow created" (AC3): each created item through `archiveConfigItem`
 * (REQ-API-012), last made first, each only after `verifyProgress` accepts the ids left. Stops at
 * the first refusal and returns the progress left;
 * `undefined` means every item is archived and the caller clears the progress.
 */
export async function archiveCreated(opts: {
  discovery: Discovery;
  progress: Progress;
  send: Send;
  save: (progress: Progress) => void;
}): Promise<{ progress?: Progress; errors?: FormUserError[] }> {
  let created = { ...opts.progress.created };
  for (const target of archiveTargets(created)) {
    const refusal = await check({ ...opts.progress, created }, opts.discovery, opts.send);
    if (refusal !== undefined) return { progress: { ...opts.progress, created }, errors: refusal };
    let errors: FormUserError[];
    try {
      const result = await opts.send(ArchiveConfigItemMutation, {
        kind: target.kind,
        id: target.id,
      });
      errors = result.archiveConfigItem.errors;
    } catch (error) {
      errors = failure(error);
    }
    if (errors.length > 0) {
      const progress = { ...opts.progress, created };
      opts.save(progress);
      return { progress, errors };
    }
    const { [target.key]: _, ...rest } = created;
    created = rest;
    if (target.kind === 'PARTNER') delete created.identifiers;
  }
  return {};
}
