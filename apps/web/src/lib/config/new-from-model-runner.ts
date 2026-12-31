import type { FormUserError } from '@spur/ui';
import { z } from 'zod';
import type { ConfigKind } from '../../gql/graphql';
import { ArchiveConfigItemMutation } from '../archive-documents';
import {
  UpsertChannelMutation,
  UpsertEnvelopeProfileMutation,
  UpsertPartnerMutation,
} from '../config-documents';
import type { Document } from '../graphql';
import { UpsertRouteMutation } from '../routing-documents';
import { UpsertTranslationRuleMutation } from '../rule-documents';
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

/** Every id the model's discovery names: none of them was made by this flow. */
function modelIds(d: Discovery): Set<string> {
  return new Set([
    d.model.id,
    ...d.model.envelopeProfiles.map((p) => p.id),
    ...d.routes.map((r) => r.id),
    ...d.channels.map((c) => c.id),
    ...d.rules.map((r) => r.id),
    ...d.groupRules.map((r) => r.id),
  ]);
}

/**
 * Why stored progress cannot be used, or undefined when it can. Local storage can be edited or
 * left over, so the flow never writes to or archives an item the model already had: a `created`
 * id that the model's discovery names, an unknown step kind or another model's progress is
 * refused, on load and before every write and every archive.
 */
export function progressProblem(progress: Progress, d: Discovery): string | undefined {
  if (progress.modelId !== d.model.id) return 'it belongs to another model partner';
  const own = modelIds(d);
  for (const [key, id] of Object.entries(progress.created)) {
    if (!STEP_KINDS.has(key.split(':')[0] ?? '')) return `it has an unknown step ${key}`;
    if (own.has(id)) return `it names an item the model partner already has (${key})`;
  }
  return undefined;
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
 * in `created` is never sent again, so a retry does not duplicate earlier items. `save` is called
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
    const problem = progressProblem(progress, opts.discovery);
    if (problem !== undefined) {
      return { ...progress, failed: { step: step.key, errors: refused(problem) } };
    }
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
 * (REQ-API-012), last made first. Stops at the first refusal and returns the progress left;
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
    const problem = progressProblem({ ...opts.progress, created }, opts.discovery);
    if (problem !== undefined)
      return { progress: { ...opts.progress, created }, errors: refused(problem) };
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
