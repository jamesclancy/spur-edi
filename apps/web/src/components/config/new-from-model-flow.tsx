'use client';
import {
  Button,
  cn,
  type FormUserError,
  focusRing,
  Input,
  StatusBadge,
  type StatusTone,
  useCan,
} from '@spur/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import {
  channelFields,
  type Discovery,
  type FieldInput,
  type FlowInputs,
  type FlowSchemas,
  formFor,
  initialInputs,
  planSteps,
  profileFields,
  type RuleCheck,
  ruleChecks,
  secretHandOff,
  stepRequest,
} from '../../lib/config/new-from-model';
import {
  archiveCreated,
  loadProgress,
  type Progress,
  progressKey,
  runSteps,
  saveProgress,
  verifyProgress,
} from '../../lib/config/new-from-model-runner';
import { configItemHref, newFromModelHref } from '../../lib/config-paths';
import { ResolveTranslationQuery } from '../../lib/rule-documents';
import { useScoped, useTenant } from '../providers';
import { useConfigClient } from './use-config-client';

// WP-828 (REQ-WEB-012, Q-968): "New partner from a model partner". Choose a model, review what
// must change, then run one mutation per step in a fixed order. Progress lives in local storage
// (ids and non-secret inputs only), so a failed step can be retried after a reload, or everything
// the flow made archived. Channel secrets are never set here (REQ-CH-004): the flow ends with a
// list for an Admin.

const linkClass = cn('underline', focusRing);

export function NewPartnerFromModel({
  userId,
  discovery,
  candidates,
  schemas,
  requested,
}: {
  userId: string;
  /** The model id in the URL, when there is one. */
  requested?: string;
  /** What the flow copies from the chosen model; null before one is chosen. */
  discovery: Discovery | null;
  candidates: { id: string; code: string; name: string }[];
  schemas: FlowSchemas;
}) {
  const canEdit = useCan('editConfig');
  const scoped = useScoped();
  const tenant = useTenant();
  const router = useRouter();
  const key = progressKey(userId, tenant);
  // Local storage exists only in the browser: read it after the first render.
  const [progress, setProgress] = useState<Progress | undefined | 'loading'>('loading');
  useEffect(() => setProgress(loadProgress(localStorage, key)), [key]);
  const resumeTo =
    progress !== 'loading' && progress && requested === undefined ? progress.modelId : undefined;
  useEffect(() => {
    if (resumeTo) router.replace(newFromModelHref(tenant, resumeTo));
  }, [resumeTo, router, tenant]);

  if (!canEdit || scoped) {
    return (
      <p className="max-w-prose">
        Creating a partner from a model needs the Developer or Admin role, without a partner scope.
      </p>
    );
  }
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <h1 className="text-2xl font-semibold">New partner from a model</h1>
      {progress === 'loading' ? null : progress && progress.modelId !== discovery?.model.id ? (
        <Unfinished
          storageKey={key}
          progress={progress}
          found={requested !== progress.modelId}
          onProgress={setProgress}
        />
      ) : !discovery ? (
        <>
          {requested !== undefined && <p role="alert">That model partner was not found.</p>}
          <ModelPicker tenant={tenant} candidates={candidates} />
        </>
      ) : (
        <Flow
          storageKey={key}
          discovery={discovery}
          schemas={schemas}
          progress={progress}
          onProgress={setProgress}
        />
      )}
    </div>
  );
}

/**
 * A stored flow for another model, or for a model that is gone: resume it, or discard the saved
 * progress. It is not archived from here: without its model, the stored ids cannot be checked
 * (see `progressProblem`), so archiving happens only after resuming.
 */
function Unfinished({
  storageKey,
  progress,
  found,
  onProgress,
}: {
  storageKey: string;
  progress: Progress;
  /** False when the stored flow's model no longer exists, so it cannot be resumed. */
  found: boolean;
  onProgress: (p: Progress | undefined) => void;
}) {
  const tenant = useTenant();
  return (
    <section aria-label="Unfinished flow" className="flex flex-col gap-2">
      <p>
        You have an unfinished flow for {progress.inputs.partner.code || 'a new partner'}.{' '}
        {found ? (
          <Link className={linkClass} href={newFromModelHref(tenant, progress.modelId)}>
            Resume it
          </Link>
        ) : (
          'Its model partner was not found, so it cannot be resumed.'
        )}
      </p>
      <Discard storageKey={storageKey} onProgress={onProgress} />
    </section>
  );
}

/** Forgets the saved progress; the items the flow made stay and can be archived on their screens. */
function Discard({
  storageKey,
  onProgress,
}: {
  storageKey: string;
  onProgress: (p: Progress | undefined) => void;
}) {
  return (
    <div>
      <Button
        variant="secondary"
        onClick={() => {
          localStorage.removeItem(storageKey);
          onProgress(undefined);
        }}
      >
        Discard the saved progress
      </Button>
    </div>
  );
}

function ModelPicker({
  tenant,
  candidates,
}: {
  tenant: string;
  candidates: { id: string; code: string; name: string }[];
}) {
  return (
    <section aria-label="Choose the model partner" className="flex flex-col gap-3">
      <p>
        Choose an existing partner to copy. Its envelope profiles, the routes and channels that
        serve it and the translation rules that name it are copied; codes, names, identifiers, hosts
        and paths are left for you to enter, and secrets are never copied.
      </p>
      <form method="get" className="flex items-end gap-2">
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="new-from-search">Search partners</label>
          <Input id="new-from-search" name="search" />
        </div>
        <Button type="submit" variant="secondary">
          Search
        </Button>
      </form>
      <ul className="flex flex-col gap-1">
        {candidates.map((p) => (
          <li key={p.id}>
            <Link
              className={linkClass}
              href={newFromModelHref(tenant, p.id)}
              aria-label={`Use ${p.code} as the model`}
            >
              {p.code}
            </Link>{' '}
            {p.name}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Flow({
  storageKey,
  discovery: d,
  schemas,
  progress,
  onProgress,
}: {
  storageKey: string;
  discovery: Discovery;
  schemas: FlowSchemas;
  progress: Progress | undefined;
  onProgress: (p: Progress | undefined) => void;
}) {
  const { send } = useConfigClient();
  const [editing, setEditing] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [archived, setArchived] = useState<'done' | FormUserError[] | null>(null);
  // Set before the first await, so a second click before the re-render starts nothing.
  const busyRef = useRef(false);
  // The stored progress is used only once `verifyProgress` proves this flow made its ids; a
  // refusal later (before a write or an archive) lands here too.
  const [loaded] = useState(progress);
  const [refusal, setRefusal] = useState<string | 'checking' | undefined>(
    loaded && Object.keys(loaded.created).length > 0 ? 'checking' : undefined,
  );
  useEffect(() => {
    if (!loaded || Object.keys(loaded.created).length === 0) return;
    let live = true;
    verifyProgress(loaded, d, send).then(
      (problem) => live && setRefusal(problem),
      (error: unknown) =>
        live &&
        setRefusal(
          `it could not be checked (${error instanceof Error ? error.message : 'request failed'})`,
        ),
    );
    return () => {
      live = false;
    };
  }, [loaded, d, send]);
  const refusedBy = (errors: readonly FormUserError[] | undefined) => {
    const first = errors?.[0];
    if (first?.code === 'PROGRESS_REFUSED') setRefusal(first.message);
  };
  const save = useCallback(
    (p: Progress) => {
      saveProgress(localStorage, storageKey, p, d, schemas);
      onProgress(p);
    },
    [storageKey, d, schemas, onProgress],
  );

  const run = async (from: Progress) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setRunning('starting');
    setEditing(false);
    setArchived(null);
    save(from);
    const steps = planSteps(d, from.inputs);
    const out = await runSteps({
      discovery: d,
      steps,
      progress: from,
      request: (step, created) => stepRequest(step, d, from.inputs, created, schemas),
      send,
      save,
      onStep: (s) => setRunning(s.key),
    });
    refusedBy(out.failed?.errors);
    busyRef.current = false;
    setRunning(null);
  };

  const archive = async () => {
    if (!progress || busyRef.current) return;
    busyRef.current = true;
    setRunning('archive');
    const out = await archiveCreated({ discovery: d, progress, send, save });
    busyRef.current = false;
    setRunning(null);
    if (out.errors) {
      refusedBy(out.errors);
      setArchived(out.errors);
      return;
    }
    localStorage.removeItem(storageKey);
    onProgress(undefined);
    setArchived('done');
  };

  if (archived === 'done') {
    return <p role="status">Every item this flow created is archived.</p>;
  }
  if (progress && refusal === 'checking') {
    return <p role="status">Checking the saved progress…</p>;
  }
  if (progress && refusal !== undefined) {
    return (
      <section aria-label="Saved progress refused" className="flex flex-col gap-2">
        <p role="alert">
          The saved progress cannot be used:{' '}
          {refusal.replace(/^The saved progress cannot be used: /, '')}. Nothing was sent from it,
          and nothing will be changed or archived from it.
        </p>
        <Discard
          storageKey={storageKey}
          onProgress={(p) => {
            setRefusal(undefined);
            onProgress(p);
          }}
        />
      </section>
    );
  }
  if (!progress || editing) {
    return (
      <Review
        d={d}
        schemas={schemas}
        initial={progress?.inputs ?? initialInputs(d, schemas.channels)}
        created={progress?.created ?? {}}
        onCancel={progress ? () => setEditing(false) : undefined}
        onSubmit={(inputs) =>
          run({ version: 1, modelId: d.model.id, created: {}, ...progress, inputs })
        }
      />
    );
  }

  const steps = planSteps(d, progress.inputs);
  const complete = steps.every((s) => progress.created[s.key] !== undefined);
  const busy = running !== null;
  return (
    <>
      <section aria-label="Progress" className="flex flex-col gap-3">
        <p>
          Copying {d.model.code} as {progress.inputs.partner.code}.
        </p>
        <ol aria-label="Steps" className="flex flex-col gap-2">
          {steps.map((s) => (
            <StepRow key={s.key} step={s} progress={progress} running={running === s.key} />
          ))}
        </ol>
        <div className="flex flex-wrap gap-2">
          {!complete && (
            <Button disabled={busy} onClick={() => run(progress)}>
              {progress.failed ? 'Retry' : 'Continue'}
            </Button>
          )}
          {!complete && (
            <Button variant="secondary" disabled={busy} onClick={() => setEditing(true)}>
              Edit inputs
            </Button>
          )}
          {Object.keys(progress.created).length > 0 && (
            <Button variant="danger" disabled={busy} onClick={archive}>
              Archive what this flow created
            </Button>
          )}
        </div>
        {Array.isArray(archived) && <Errors errors={archived} prefix="Archiving stopped:" />}
      </section>
      {complete && (
        <Finished
          d={d}
          progress={progress}
          schemas={schemas}
          onFinish={() => {
            localStorage.removeItem(storageKey);
            onProgress(undefined);
          }}
        />
      )}
    </>
  );
}

const STATE: Record<string, { text: string; tone: StatusTone }> = {
  done: { text: 'Done', tone: 'success' },
  failed: { text: 'Failed', tone: 'danger' },
  running: { text: 'Running', tone: 'info' },
  pending: { text: 'To do', tone: 'neutral' },
};

const ITEM_KIND = {
  partner: 'partner',
  identifiers: 'partner',
  channel: 'channel',
  route: 'route',
  rule: 'rule',
} as const;

function StepRow({
  step,
  progress,
  running,
}: {
  step: ReturnType<typeof planSteps>[number];
  progress: Progress;
  running: boolean;
}) {
  const tenant = useTenant();
  const id = progress.created[step.key];
  const failed = progress.failed?.step === step.key ? progress.failed.errors : undefined;
  const state = id ? 'done' : failed ? 'failed' : running ? 'running' : 'pending';
  const kind = step.kind === 'profile' ? undefined : ITEM_KIND[step.kind];
  return (
    <li data-step={step.key} data-state={state} className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={STATE[state]?.tone ?? 'neutral'}>{STATE[state]?.text}</StatusBadge>
        <span>{step.label}</span>
        {id && kind && step.kind !== 'identifiers' && (
          <Link className={cn('text-sm', linkClass)} href={configItemHref(tenant, kind, id)}>
            Open
            <span className="sr-only"> the result of: {step.label}</span>
          </Link>
        )}
      </div>
      {failed && <Errors errors={failed} />}
    </li>
  );
}

function Errors({ errors, prefix }: { errors: readonly FormUserError[]; prefix?: string }) {
  return (
    <div role="alert" className="text-sm">
      {prefix}{' '}
      {errors
        .map((e) => `${e.field?.length ? `${e.field.join('.')}: ` : ''}${e.message} (${e.code})`)
        .join(' ')}
    </div>
  );
}

/** A labelled text input; `list` fields take one value per line. */
function Field({
  label,
  value,
  onChange,
  disabled,
  required,
  kind = 'text',
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  required?: boolean;
  kind?: FieldInput['kind'];
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id}>
        {label}
        {kind === 'list' ? ' (one per line)' : ''}
      </label>
      {kind === 'list' ? (
        <textarea
          id={id}
          className="rounded border border-border bg-bg px-2 py-1"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <Input
          id={id}
          type={kind === 'number' ? 'number' : 'text'}
          value={value}
          required={required}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

function Group({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-2 rounded-md border border-border p-4">
      <legend className="px-1 font-medium">{legend}</legend>
      {children}
    </fieldset>
  );
}

/** Deliverable 2: every field that must change, grouped by item. Created items are read-only. */
function Review({
  d,
  schemas,
  initial,
  created,
  onSubmit,
  onCancel,
}: {
  d: Discovery;
  schemas: FlowSchemas;
  initial: FlowInputs;
  created: Readonly<Record<string, string>>;
  onSubmit: (inputs: FlowInputs) => void;
  onCancel?: () => void;
}) {
  const [inputs, setInputs] = useState<FlowInputs>(initial);
  const blankChannel: FlowInputs['channels'][string] = {
    copy: true,
    code: '',
    name: '',
    settings: {},
  };
  const setPartner = (patch: Partial<Pick<FlowInputs['partner'], 'code' | 'name'>>) =>
    setInputs((x) => ({ ...x, partner: { ...x.partner, ...patch } }));
  const setIdentifier = (at: number, value: string) =>
    setInputs((x) => ({
      ...x,
      partner: {
        ...x.partner,
        identifiers: x.partner.identifiers.map((row, i) => (i === at ? { ...row, value } : row)),
      },
    }));
  const setProfile = (id: string, path: string, value: string) =>
    setInputs((x) => ({
      ...x,
      profiles: { ...x.profiles, [id]: { ...x.profiles[id], [path]: value } },
    }));
  const setChannel = (
    id: string,
    patch: Partial<{ copy: boolean; code: string; name: string }>,
    setting?: [string, string],
  ) =>
    setInputs((x) => {
      const own = x.channels[id] ?? blankChannel;
      const settings = setting ? { ...own.settings, [setting[0]]: setting[1] } : own.settings;
      return { ...x, channels: { ...x.channels, [id]: { ...own, ...patch, settings } } };
    });
  const setRoute = (id: string, patch: Partial<{ code: string; name: string }>) =>
    setInputs((x) => ({
      ...x,
      routes: { ...x.routes, [id]: { code: '', name: '', ...x.routes[id], ...patch } },
    }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit(inputs);
  };
  const partnerMade = created.partner !== undefined;
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" aria-labelledby="new-from-review">
      <h2 id="new-from-review" className="text-lg font-semibold">
        Review the new partner
      </h2>
      <p className="text-sm">Copying {d.model.code}. Fill in what must differ from the model.</p>
      <Group legend="Partner">
        <Field
          label="Code"
          required
          disabled={partnerMade}
          value={inputs.partner.code}
          onChange={(code) => setPartner({ code })}
        />
        <Field
          label="Name"
          required
          disabled={partnerMade}
          value={inputs.partner.name}
          onChange={(name) => setPartner({ name })}
        />
        {inputs.partner.identifiers.map((ident, i) => (
          <Field
            // Identifiers are a fixed list copied from the model, so the index is stable.
            key={`${ident.standard}-${ident.qualifier}-${i}`}
            label={`Identifier value (${ident.standard} ${ident.qualifier})`}
            required
            disabled={created.identifiers !== undefined}
            value={ident.value}
            onChange={(v) => setIdentifier(i, v)}
          />
        ))}
      </Group>
      {d.profiles.map((p) => {
        const fields = profileFields(p.settings);
        return (
          <Group key={p.id} legend={`${p.editype.toLowerCase()} envelope profile`}>
            {fields.length === 0 && (
              <p className="text-sm">Copied as it is; nothing in it names the partner.</p>
            )}
            {fields.map((f) => (
              <Field
                key={f.path}
                label={f.path}
                kind={f.kind}
                disabled={created[`profile:${p.id}`] !== undefined}
                value={inputs.profiles[p.id]?.[f.path] ?? ''}
                onChange={(v) => setProfile(p.id, f.path, v)}
              />
            ))}
          </Group>
        );
      })}
      {d.channels.map((c) => {
        const own = inputs.channels[c.id] ?? blankChannel;
        const made = created[`channel:${c.id}`] !== undefined;
        const form = formFor(schemas.channels, c);
        return (
          <Group key={c.id} legend={`Channel like ${c.code}`}>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={own.copy}
                disabled={made}
                onChange={(e) => setChannel(c.id, { copy: e.target.checked })}
              />
              Copy {c.code} (clear to reuse it in the new routes)
            </label>
            {own.copy && (
              <>
                <Field
                  label="Code"
                  required
                  disabled={made}
                  value={own.code}
                  onChange={(code) => setChannel(c.id, { code })}
                />
                <Field
                  label="Name"
                  required
                  disabled={made}
                  value={own.name}
                  onChange={(name) => setChannel(c.id, { name })}
                />
                {channelFields(c, form).map((f) => (
                  <Field
                    key={f.path}
                    label={f.path}
                    kind={f.kind}
                    disabled={made}
                    value={own.settings[f.path] ?? ''}
                    onChange={(v) => setChannel(c.id, {}, [f.path, v])}
                  />
                ))}
                {(form?.secretFields.length ?? 0) > 0 && (
                  <p className="text-sm">
                    Secrets are not copied; an Admin sets them after the flow.
                  </p>
                )}
              </>
            )}
          </Group>
        );
      })}
      {d.routes.map((r) => {
        const made = created[`route:${r.id}`] !== undefined;
        const own = inputs.routes[r.id] ?? { code: '', name: '' };
        return (
          <Group key={r.id} legend={`Route like ${r.code}`}>
            <Field
              label="Code"
              required
              disabled={made}
              value={own.code}
              onChange={(code) => setRoute(r.id, { code })}
            />
            <Field
              label="Name"
              required
              disabled={made}
              value={own.name}
              onChange={(name) => setRoute(r.id, { name })}
            />
          </Group>
        );
      })}
      <Group legend="Translation rules">
        {d.rules.length + d.groupRules.length === 0 && (
          <p className="text-sm">No rule names {d.model.code} or its groups.</p>
        )}
        <ul className="text-sm">
          {d.rules.map((r) => (
            <li key={r.id}>
              {r.fromEditype.toLowerCase()} {r.fromMessageType}: copied with the new partner in
              place of {d.model.code}
            </li>
          ))}
          {d.groupRules.map((r) => (
            <li key={r.id}>
              {r.fromEditype.toLowerCase()} {r.fromMessageType}: reaches {d.model.code} through a
              group, so it is not copied; add the new partner to the group to use it
            </li>
          ))}
        </ul>
      </Group>
      <div className="flex gap-2">
        <Button type="submit">Create the partner and its items</Button>
        {onCancel && (
          <Button variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** Deliverables 5 and 6: the secret hand-off list and the "which rule fires" check. */
function Finished({
  d,
  progress,
  schemas,
  onFinish,
}: {
  d: Discovery;
  progress: Progress;
  schemas: FlowSchemas;
  onFinish: () => void;
}) {
  const tenant = useTenant();
  const router = useRouter();
  const handOff = secretHandOff(d, progress.inputs, progress.created, schemas.channels);
  const checks = ruleChecks(d, progress.created);
  const partnerId = progress.created.partner as string;
  return (
    <>
      <section aria-labelledby="new-from-secrets" className="flex flex-col gap-2">
        <h2 id="new-from-secrets" className="text-lg font-semibold">
          Channel secrets for an Admin
        </h2>
        {handOff.length === 0 ? (
          <p className="text-sm">No created channel needs a secret.</p>
        ) : (
          <>
            <p className="text-sm">
              Secrets are never copied. An Admin opens each channel and sets its secret there.
            </p>
            <ul className="flex flex-col gap-1 text-sm">
              {handOff.map((h) => (
                <li key={h.id}>
                  <Link className={linkClass} href={configItemHref(tenant, 'channel', h.id)}>
                    {h.code}
                  </Link>
                  : {h.fields.join(', ')}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section aria-labelledby="new-from-check" className="flex flex-col gap-2">
        <h2 id="new-from-check" className="text-lg font-semibold">
          Which rule fires
        </h2>
        {checks.length === 0 ? (
          <p className="text-sm">No rule was copied.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm">
            {checks.map((c) => (
              <CheckRow key={c.ruleId} check={c} />
            ))}
          </ul>
        )}
      </section>
      <div>
        <Button
          onClick={() => {
            onFinish();
            router.push(configItemHref(tenant, 'partner', partnerId));
          }}
        >
          Finish and open the partner
        </Button>
      </div>
    </>
  );
}

function CheckRow({ check }: { check: RuleCheck }) {
  const { send } = useConfigClient();
  const [result, setResult] = useState<
    { ruleId: string | null; error: string | null } | 'failed'
  >();
  // The check is rebuilt on every render; its input as text keeps the request to one per change.
  const input = JSON.stringify(check.input);
  useEffect(() => {
    let live = true;
    send(ResolveTranslationQuery, { input: JSON.parse(input) }).then(
      (r) =>
        live &&
        setResult({
          ruleId: r.resolveTranslation.rule?.id ?? null,
          error: r.resolveTranslation.errorCode,
        }),
      () => live && setResult('failed'),
    );
    return () => {
      live = false;
    };
  }, [send, input]);
  const state =
    result === undefined
      ? 'checking'
      : result === 'failed'
        ? 'failed'
        : result.ruleId === check.ruleId
          ? 'copied'
          : 'other';
  const text = {
    checking: 'checking…',
    failed: 'the check could not run',
    copied: 'the copied rule fires',
    other: `another rule fires${result !== 'failed' && result?.error ? ` (${result.error})` : ''}`,
  }[state];
  return (
    <li data-check={state}>
      {check.label} from the new partner: {text}
    </li>
  );
}
