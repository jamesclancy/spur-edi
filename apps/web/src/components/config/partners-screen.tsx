'use client';
import {
  Button,
  cn,
  type FormUserError,
  focusRing,
  type JsonSchema,
  RoleGate,
  SchemaForm,
  TabsContent,
  TabsList,
  TabsRoot,
  TabsTrigger,
  useCan,
} from '@spur/ui';
import Link from 'next/link';
import { type FormEvent, useEffect, useId, useState } from 'react';
import type { ConfigPartnersQuery, Editype } from '../../gql/graphql';
import { notArchived } from '../../lib/archive';
import { listHref, PARTNER_RANGE } from '../../lib/artifact-filter';
import { copyPartner, type PartnerCopy } from '../../lib/config/copy';
import {
  ConfigMemberPickerQuery,
  DeletePartnerMutation,
  UpsertEnvelopeProfileMutation,
  UpsertPartnerGroupMutation,
  UpsertPartnerMutation,
} from '../../lib/config-documents';
import { formErrors } from '../../lib/config-forms';
import { configItemHref, newFromModelHref } from '../../lib/config-paths';
import type { ChecklistItem } from '../../lib/go-live';
import { envelopeHelp, PARTNER_HELP } from '../../lib/help-links';
import { HelpLink } from '../help-link';
import { useScoped, useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { ArchiveActions, ArchivedBadge, ShowArchivedToggle } from './archive-controls';
import { CloneAction } from './clone-action';
import { ConfigDialog } from './config-dialog';
import { GoLiveChecklist } from './go-live-checklist';
import { useConfigClient } from './use-config-client';

export type PartnerRow = ConfigPartnersQuery['partners']['edges'][number]['node'];

/** A partner as the group dialog lists it. */
export interface PartnerOption {
  id: string;
  code: string;
  name: string;
}

export interface PartnerGroupSummary {
  id: string;
  code: string;
  name: string;
  members: PartnerOption[];
  memberIds: string[];
  /** CR-087: set when the group is archived (listed only with "Show archived"). */
  archivedAt?: string | null;
}

export interface PartnersScreenProps {
  partners: PartnerRow[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  /** Every partner group of the tenant, from `partnerGroups`, members or not. */
  groups: PartnerGroupSummary[];
  /** Generated `PartnerInput` and envelope profile schemas per editype (REQ-WEB-009). */
  partnerSchema: JsonSchema;
  envelopeSchemas: Record<string, JsonSchema>;
}

type Dialog =
  | { kind: 'partner'; partner?: PartnerRow }
  | { kind: 'group'; group?: PartnerGroupSummary }
  | { kind: 'delete'; partner: PartnerRow }
  | null;

/** Partners with identifiers, groups, envelope profiles and ack SLA (section 14). */
export function PartnersScreen(props: PartnersScreenProps) {
  const { partners, pageInfo, groups } = props;
  const tenant = useTenant();
  const canEdit = useCan('editConfig');
  const scoped = useScoped();
  const [dialog, setDialog] = useState<Dialog>(null);
  const close = () => setDialog(null);
  return (
    <>
      <h1 className="text-2xl font-semibold">Partners</h1>
      <UrlDataTable<PartnerRow>
        caption="Partners"
        rows={partners}
        pageInfo={pageInfo}
        filters={[
          { id: 'search', label: 'Search' },
          {
            id: 'active',
            label: 'Active',
            options: [
              { value: 'true', label: 'Active' },
              { value: 'false', label: 'Inactive' },
            ],
          },
          {
            id: 'group',
            label: 'Group',
            options: groups.map((g) => ({ value: g.id, label: g.name })),
          },
        ]}
        toolbar={
          <>
            <RoleGate capability="editConfig">
              <Button onClick={() => setDialog({ kind: 'partner' })}>New partner</Button>
            </RoleGate>
            {/* WP-828: a partner-scoped member cannot create config (REQ-SEC-015). */}
            {canEdit && !scoped && (
              <Link
                className={cn('self-center underline', focusRing)}
                href={newFromModelHref(tenant)}
              >
                New partner from a model
              </Link>
            )}
            <ShowArchivedToggle />
          </>
        }
        columns={[
          {
            id: 'code',
            header: 'Code',
            cell: ({ row }) => (
              <>
                <Link
                  className={cn('underline', focusRing)}
                  href={configItemHref(tenant, 'partner', row.original.id)}
                >
                  {row.original.code}
                </Link>
                <ArchivedBadge archivedAt={row.original.archivedAt} />
              </>
            ),
          },
          { accessorKey: 'name', header: 'Name', enableSorting: false },
          {
            id: 'identifiers',
            header: 'Identifiers',
            cell: ({ row }) =>
              row.original.identifiers
                .map((i) => `${i.standard} ${i.qualifier}:${i.value}`)
                .join(', '),
          },
          {
            id: 'groups',
            header: 'Groups',
            cell: ({ row }) => row.original.groups.map((g) => g.code).join(', '),
          },
          {
            id: 'ackSla',
            header: 'Ack SLA',
            cell: ({ row }) =>
              // CR-032: no deadline of its own, so the tenant default applies.
              row.original.ackSlaMinutes === null ? 'Default' : `${row.original.ackSlaMinutes} min`,
          },
          {
            id: 'active',
            header: 'Active',
            cell: ({ row }) => (row.original.active ? 'Active' : 'Inactive'),
          },
          {
            id: 'actions',
            header: 'Actions',
            cell: ({ row }) => (
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  aria-label={`${canEdit ? 'Edit' : 'View'} ${row.original.code}`}
                  onClick={() => setDialog({ kind: 'partner', partner: row.original })}
                >
                  {canEdit ? 'Edit' : 'View'}
                </Button>
                <ArchiveActions
                  kind="PARTNER"
                  id={row.original.id}
                  label={row.original.code}
                  archivedAt={row.original.archivedAt}
                />
                {row.original.archivedAt == null && (
                  <RoleGate capability="editConfig">
                    <Button
                      variant="danger"
                      aria-label={`Delete ${row.original.code}`}
                      onClick={() => setDialog({ kind: 'delete', partner: row.original })}
                    >
                      Delete
                    </Button>
                  </RoleGate>
                )}
              </div>
            ),
          },
        ]}
      />
      <section aria-labelledby="groups-heading" className="mt-8 flex flex-col gap-2">
        <h2 id="groups-heading" className="text-lg font-semibold">
          Partner groups
        </h2>
        <ul className="flex flex-col gap-1 text-sm">
          {groups.map((g) => (
            <li key={g.id} className="flex items-center gap-2">
              <span>
                {g.name} ({g.code}): {g.memberIds.length} members
                <ArchivedBadge archivedAt={g.archivedAt} />
              </span>
              {g.archivedAt == null && (
                <RoleGate capability="editConfig">
                  <Button
                    variant="ghost"
                    aria-label={`Edit group ${g.code}`}
                    onClick={() => setDialog({ kind: 'group', group: g })}
                  >
                    Edit
                  </Button>
                </RoleGate>
              )}
              <ArchiveActions
                kind="PARTNER_GROUP"
                id={g.id}
                label={`group ${g.code}`}
                archivedAt={g.archivedAt}
              />
            </li>
          ))}
        </ul>
        <div>
          <RoleGate capability="editConfig">
            <Button variant="secondary" onClick={() => setDialog({ kind: 'group' })}>
              New group
            </Button>
          </RoleGate>
        </div>
      </section>
      {dialog?.kind === 'partner' && (
        <PartnerDialog
          {...props}
          // The dialog stays open across saves on its Groups and Envelope profiles tabs; read
          // the partner from the refreshed list so new profiles show and are not added twice.
          partner={
            dialog.partner && (partners.find((p) => p.id === dialog.partner?.id) ?? dialog.partner)
          }
          onClose={close}
        />
      )}
      {dialog?.kind === 'group' && <GroupDialog group={dialog.group} onClose={close} />}
      {dialog?.kind === 'delete' && <DeleteDialog partner={dialog.partner} onClose={close} />}
    </>
  );
}

function partnerValues(p: PartnerRow | PartnerCopy): Record<string, unknown> {
  const values: Record<string, unknown> = {
    code: p.code,
    name: p.name,
    isSelf: p.isSelf,
    active: p.active,
    identifiers: p.identifiers,
  };
  if (p.attributes !== undefined) values.attributes = p.attributes;
  if (p.ackSlaMinutes !== null) values.ackSlaMinutes = p.ackSlaMinutes;
  return values;
}

type PartnerEditorProps = Pick<
  PartnersScreenProps,
  'partnerSchema' | 'envelopeSchemas' | 'groups'
> & {
  partner?: PartnerRow;
  /** A clone's starting values (WP-827); saving creates a new partner. */
  copy?: PartnerCopy;
  onSaved?: (id?: string) => void;
};

const partnerTitle = (partner: PartnerRow | undefined, canEdit: boolean) =>
  partner ? `${canEdit ? 'Edit' : 'View'} partner ${partner.code}` : 'New partner';

/** The partner form with its Groups and Envelope profiles tabs: the dialog and the item page. */
function PartnerEditor({
  partner,
  copy,
  partnerSchema,
  envelopeSchemas,
  groups,
  onSaved,
}: PartnerEditorProps) {
  const canEdit = useCan('editConfig');
  const { send, done } = useConfigClient();
  const form = (
    <>
      {/* WP-910 deliverable 3: the generated partner attributes reference. */}
      <p className="mb-2">
        <HelpLink target={PARTNER_HELP} text="Settings reference" />
      </p>
      <SchemaForm
        schema={partnerSchema}
        label={partnerTitle(partner, canEdit)}
        value={partner ? partnerValues(partner) : copy ? partnerValues(copy) : undefined}
        readOnly={!canEdit}
        onSubmit={async (values) => {
          const input = {
            ...(values as { code: string; name: string }),
            // CR-032: an emptied deadline clears it; leaving it out would keep the old number.
            ackSlaMinutes: (values.ackSlaMinutes as number | undefined) ?? null,
            id: partner?.id,
          };
          const result = await send(UpsertPartnerMutation, { input });
          const errors = formErrors(result.upsertPartner.errors);
          if (errors.length === 0) {
            done();
            onSaved?.(result.upsertPartner.partner?.id);
          }
          return errors;
        }}
      />
    </>
  );
  if (!partner) return form;
  return (
    <TabsRoot defaultValue="partner">
      <TabsList aria-label="Partner sections" className="mb-4">
        <TabsTrigger value="partner">Partner</TabsTrigger>
        <TabsTrigger value="groups">Groups</TabsTrigger>
        <TabsTrigger value="envelopes">Envelope profiles</TabsTrigger>
      </TabsList>
      <TabsContent value="partner">{form}</TabsContent>
      <TabsContent value="groups">
        <MembershipForm partner={partner} groups={notArchived(groups)} />
      </TabsContent>
      <TabsContent value="envelopes">
        <EnvelopeProfiles partner={partner} schemas={envelopeSchemas} />
      </TabsContent>
    </TabsRoot>
  );
}

function PartnerDialog({
  onClose,
  ...props
}: PartnersScreenProps & { partner?: PartnerRow; onClose(): void }) {
  const canEdit = useCan('editConfig');
  return (
    <ConfigDialog title={partnerTitle(props.partner, canEdit)} open onOpenChange={onClose}>
      <PartnerEditor {...props} onSaved={onClose} />
    </ConfigDialog>
  );
}

/** The partner item page (Q-140): the dialog's form and tabs; read-only below Developer. */
export function PartnerItem({
  goLive,
  ...props
}: PartnerEditorProps & {
  partner: PartnerRow;
  /** WP-829: the go-live checklist; left out for a partner-scoped member (SPEC-Q-1089). */
  goLive?: ChecklistItem[] | 'unavailable' | undefined;
}) {
  const tenant = useTenant();
  const canEdit = useCan('editConfig');
  const scoped = useScoped();
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">
        Partner {props.partner.code}
        <ArchivedBadge archivedAt={props.partner.archivedAt} />
      </h1>
      <div className="flex flex-wrap items-center gap-2">
        <ArchiveActions
          kind="PARTNER"
          id={props.partner.id}
          label={props.partner.code}
          archivedAt={props.partner.archivedAt}
        />
        <CloneAction
          kind="partner"
          code={props.partner.code}
          archived={props.partner.archivedAt != null}
          description="Code, name and identifiers are left for you to enter. Groups and envelope profiles are not copied."
        >
          {(onCreated) => (
            <PartnerEditor
              partnerSchema={props.partnerSchema}
              envelopeSchemas={props.envelopeSchemas}
              groups={props.groups}
              copy={copyPartner(props.partner, props.partnerSchema)}
              onSaved={onCreated}
            />
          )}
        </CloneAction>
        {canEdit && !scoped && props.partner.archivedAt == null && (
          <Link
            className={cn('underline', focusRing)}
            href={newFromModelHref(tenant, props.partner.id)}
          >
            New partner from this model
          </Link>
        )}
      </div>
      <PartnerActivityLinks tenant={tenant} partnerId={props.partner.id} />
      {goLive !== undefined && <GoLiveChecklist checklist={goLive} />}
      <PartnerEditor {...props} />
    </div>
  );
}

/**
 * WP-856: the partner's documents and files, on the list screens filtered to it. Every role,
 * scoped members included, opens those screens, so every role sees the links.
 */
function PartnerActivityLinks({ tenant, partnerId }: { tenant: string; partnerId: string }) {
  const links = [
    ['documents', 'View documents'],
    ['inbound', 'View inbound files'],
    ['outbound', 'View outbound files'],
  ] as const;
  return (
    <nav aria-label="Partner activity" className="flex flex-wrap gap-4">
      {links.map(([screen, text]) => (
        <Link
          key={screen}
          className={cn('underline', focusRing)}
          href={listHref(encodeURIComponent(tenant), screen, { partnerId, range: PARTNER_RANGE })}
        >
          {text}
        </Link>
      ))}
    </nav>
  );
}

/** Group membership of one partner; each changed group is saved with `upsertPartnerGroup`. */
function MembershipForm({
  partner,
  groups,
}: {
  partner: PartnerRow;
  groups: PartnerGroupSummary[];
}) {
  const canEdit = useCan('editConfig');
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const chosen = new FormData(event.currentTarget).getAll('group').map(String);
    const changes = groups.flatMap((g) => {
      const member = g.memberIds.includes(partner.id);
      if (member === chosen.includes(g.id)) return [];
      const memberIds = member
        ? g.memberIds.filter((id) => id !== partner.id)
        : [...g.memberIds, partner.id];
      return [{ g, memberIds }];
    });
    const problems: string[] = [];
    for (const { g, memberIds } of changes) {
      const result = await send(UpsertPartnerGroupMutation, {
        input: { id: g.id, code: g.code, name: g.name, memberIds },
      });
      problems.push(...result.upsertPartnerGroup.errors.map((e) => e.message));
    }
    setErrors(problems);
    setSaved(problems.length === 0);
    if (problems.length === 0) done();
  };
  return (
    <form
      aria-label={`Groups of ${partner.code}`}
      onSubmit={submit}
      className="flex flex-col gap-3"
    >
      {errors.length > 0 && (
        <ul role="alert" className="text-sm text-danger">
          {errors.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
      <fieldset disabled={!canEdit} className="flex flex-col gap-1 text-sm">
        <legend className="mb-1 font-medium">Member of</legend>
        {groups.length === 0 && <p className="text-fg-muted">No groups yet.</p>}
        {groups.map((g) => (
          <label key={g.id} className="flex items-center gap-2">
            <input
              type="checkbox"
              name="group"
              value={g.id}
              defaultChecked={g.memberIds.includes(partner.id)}
            />
            {g.name} ({g.code})
          </label>
        ))}
      </fieldset>
      {canEdit && (
        <div className="flex items-center gap-2">
          <Button type="submit">Save groups</Button>
          <span role="status" className="text-sm">
            {saved ? 'Groups saved' : ''}
          </span>
        </div>
      )}
    </form>
  );
}

/** Envelope profiles per editype, through SchemaForm on the envelope settings schema. */
function EnvelopeProfiles({
  partner,
  schemas,
}: {
  partner: PartnerRow;
  schemas: Record<string, JsonSchema>;
}) {
  const canEdit = useCan('editConfig');
  const { send, done } = useConfigClient();
  const id = useId();
  const editypes = Object.keys(schemas);
  // CR-087: archived profiles (the item page lists them) do not count; a new one may replace them.
  const active = notArchived(partner.envelopeProfiles);
  const missing = editypes.filter((e) => !active.some((p) => p.editype === e));
  const [adding, setAdding] = useState<string | null>(null);
  const save =
    (editype: string, profileId?: string) =>
    async (settings: Record<string, unknown>): Promise<FormUserError[]> => {
      const result = await send(UpsertEnvelopeProfileMutation, {
        input: { id: profileId, partnerId: partner.id, editype: editype as Editype, settings },
      });
      const errors = formErrors(result.upsertEnvelopeProfile.errors);
      if (errors.length === 0) {
        setAdding(null);
        done();
      }
      return errors.map((e) => ({
        ...e,
        field: e.field?.[0] === 'settings' ? e.field.slice(1) : null,
      }));
    };
  const blank = (editype: string): JsonSchema => schemas[editype] ?? { type: 'object' };
  return (
    <div className="flex flex-col gap-6">
      {partner.envelopeProfiles.map((p) => (
        <section key={p.id} aria-label={`${p.editype} envelope profile`}>
          <div className="mb-2 flex items-center gap-2">
            <h3 className="font-medium">
              {p.editype}
              <ArchivedBadge archivedAt={p.archivedAt} />
            </h3>
            <ArchiveActions
              kind="ENVELOPE_PROFILE"
              id={p.id}
              label={`${partner.code} ${p.editype} envelope profile`}
              archivedAt={p.archivedAt}
            />
          </div>
          <p className="mb-2">
            <HelpLink target={envelopeHelp(p.editype)} text="Settings reference" />
          </p>
          <SchemaForm
            schema={blank(p.editype)}
            label={`${p.editype} envelope profile`}
            value={p.settings as Record<string, unknown>}
            readOnly={!canEdit || p.archivedAt != null}
            onSubmit={save(p.editype, p.id)}
          />
        </section>
      ))}
      {active.length === 0 && (
        <p className="text-sm text-fg-muted">No envelope profiles; tenant defaults apply.</p>
      )}
      {canEdit && missing.length > 0 && (
        <div className="flex flex-col gap-3">
          <div className="flex items-end gap-2 text-sm">
            <div className="flex flex-col gap-1">
              <label htmlFor={`${id}-editype`}>Editype</label>
              <select
                id={`${id}-editype`}
                className="rounded-md border border-border bg-surface px-2 py-1 text-fg"
                value={adding ?? missing[0]}
                onChange={(e) => setAdding(e.currentTarget.value)}
              >
                {missing.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </select>
            </div>
            {adding === null && (
              <Button variant="secondary" onClick={() => setAdding(missing[0] ?? null)}>
                Add envelope profile
              </Button>
            )}
          </div>
          {adding !== null && (
            <>
              <p>
                <HelpLink target={envelopeHelp(adding)} text="Settings reference" />
              </p>
              <SchemaForm
                key={adding}
                schema={blank(adding)}
                label={`New ${adding} envelope profile`}
                onSubmit={save(adding)}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface PickerPage {
  partners: PartnerOption[];
  endCursor: string | null;
  hasNextPage: boolean;
  state: 'loading' | 'ready' | 'failed';
}

/**
 * Pages or searches `partners` for the group dialog, 25 at a time, instead of loading
 * every partner up front. A newer search wins over a slower, older one.
 */
function useMemberPicker(search: string) {
  const { send } = useConfigClient();
  const [page, setPage] = useState<PickerPage>({
    partners: [],
    endCursor: null,
    hasNextPage: false,
    state: 'loading',
  });
  const term = search.trim() || undefined;
  useEffect(() => {
    let current = true;
    setPage((p) => ({ ...p, state: 'loading' }));
    const timer = setTimeout(
      () => {
        send(ConfigMemberPickerQuery, { search: term }).then(
          ({ partners }) => {
            if (!current) return;
            setPage({
              partners: partners.edges.map((e) => e.node),
              endCursor: partners.pageInfo.endCursor ?? null,
              hasNextPage: partners.pageInfo.hasNextPage,
              state: 'ready',
            });
          },
          () => current && setPage((p) => ({ ...p, state: 'failed' })),
        );
      },
      term ? 200 : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [term, send]);
  const more = async () => {
    const after = page.endCursor ?? undefined;
    setPage((p) => ({ ...p, state: 'loading' }));
    try {
      const { partners } = await send(ConfigMemberPickerQuery, { search: term, after });
      setPage((p) =>
        p.endCursor !== (after ?? null)
          ? p
          : {
              partners: [...p.partners, ...partners.edges.map((e) => e.node)],
              endCursor: partners.pageInfo.endCursor ?? null,
              hasNextPage: partners.pageInfo.hasNextPage,
              state: 'ready',
            },
      );
    } catch {
      setPage((p) => ({ ...p, state: 'failed' }));
    }
  };
  return { ...page, more };
}

const label = (p: PartnerOption) => `${p.name} (${p.code})`;

function GroupDialog({ group, onClose }: { group?: PartnerGroupSummary; onClose(): void }) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  // Members stay listed once shown, so unchecking one by mistake can be undone.
  const [listed, setListed] = useState<PartnerOption[]>(group?.members ?? []);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(group?.memberIds));
  const [search, setSearch] = useState('');
  const picker = useMemberPicker(search);
  const listedIds = new Set(listed.map((p) => p.id));
  const offered = picker.partners.filter((p) => !listedIds.has(p.id));
  const add = (p: PartnerOption) => {
    setListed((l) => (l.some((x) => x.id === p.id) ? l : [...l, p]));
    setChosen((c) => new Set(c).add(p.id));
  };
  const toggle = (partnerId: string) =>
    setChosen((c) => {
      const next = new Set(c);
      if (!next.delete(partnerId)) next.add(partnerId);
      return next;
    });
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const result = await send(UpsertPartnerGroupMutation, {
      input: {
        id: group?.id,
        code: String(data.get('code') ?? ''),
        name: String(data.get('name') ?? ''),
        memberIds: listed.filter((p) => chosen.has(p.id)).map((p) => p.id),
      },
    });
    const problems = formErrors(result.upsertPartnerGroup.errors);
    setErrors(problems);
    if (problems.length === 0) {
      done();
      onClose();
    }
  };
  const errorFor = (field: string) => errors.find((e) => e.field?.[0] === field)?.message;
  const input = 'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg';
  const text = (name: 'code' | 'name', label: string) => {
    const error = errorFor(name);
    return (
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor={`${id}-${name}`}>{label}</label>
        <input
          id={`${id}-${name}`}
          name={name}
          required
          className={input}
          defaultValue={group?.[name]}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-${name}-error` : undefined}
        />
        {error && (
          <p id={`${id}-${name}-error`} role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
    );
  };
  const inline = new Set(['code', 'name', 'memberIds']);
  const other = errors.filter((e) => !inline.has(String(e.field?.[0])));
  const membersError = errorFor('memberIds');
  const pickerStatus =
    picker.state === 'loading'
      ? 'Loading partners…'
      : picker.state === 'failed'
        ? 'Partners could not be loaded.'
        : `${offered.length === 0 ? 'No' : offered.length} partners to add${picker.hasNextPage ? ', more available' : ''}.`;
  return (
    <ConfigDialog
      title={group ? `Edit group ${group.code}` : 'New group'}
      open
      onOpenChange={onClose}
    >
      <form aria-label="Partner group" onSubmit={submit} className="flex flex-col gap-3">
        {other.length > 0 && (
          <ul role="alert" className="text-sm text-danger">
            {other.map((e) => (
              <li key={e.message}>{e.message}</li>
            ))}
          </ul>
        )}
        {text('code', 'Code')}
        {text('name', 'Name')}
        <fieldset
          className="flex flex-col gap-1 text-sm"
          aria-invalid={membersError ? true : undefined}
          aria-describedby={membersError ? `${id}-members-error` : undefined}
        >
          <legend className="mb-1 font-medium">Members</legend>
          {membersError && (
            <p id={`${id}-members-error`} role="alert" className="text-xs text-danger">
              {membersError}
            </p>
          )}
          {listed.length === 0 && <p className="text-fg-muted">No members.</p>}
          {listed.map((p) => (
            <label key={p.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                name="member"
                value={p.id}
                checked={chosen.has(p.id)}
                onChange={() => toggle(p.id)}
              />
              {label(p)}
            </label>
          ))}
        </fieldset>
        <section aria-label="Add members" className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-find`}>Find partners</label>
          <input
            id={`${id}-find`}
            type="search"
            className={input}
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            // Enter searches as typed; it must not save the group.
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          />
          <p role="status" className="text-xs text-fg-muted">
            {pickerStatus}
          </p>
          <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto">
            {offered.map((p) => (
              <li key={p.id} className="flex items-center gap-2">
                <span>{label(p)}</span>
                <Button variant="ghost" aria-label={`Add ${label(p)}`} onClick={() => add(p)}>
                  Add
                </Button>
              </li>
            ))}
          </ul>
          {picker.hasNextPage && (
            <div>
              <Button
                variant="secondary"
                disabled={picker.state === 'loading'}
                onClick={() => void picker.more()}
              >
                More partners
              </Button>
            </div>
          )}
        </section>
        <div>
          <Button type="submit">Save group</Button>
        </div>
      </form>
    </ConfigDialog>
  );
}

/** `deletePartner` refuses while the partner is referenced (Q-074); the reason is shown. */
function DeleteDialog({ partner, onClose }: { partner: PartnerRow; onClose(): void }) {
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<string[]>([]);
  return (
    <ConfigDialog
      title={`Delete partner ${partner.code}`}
      description="The partner is removed. Partners still used by routes, rules, groups or envelope profiles cannot be deleted."
      open
      onOpenChange={onClose}
    >
      {errors.length > 0 && (
        <ul role="alert" className="mb-3 text-sm text-danger">
          {errors.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Button
          variant="danger"
          onClick={async () => {
            const result = await send(DeletePartnerMutation, { id: partner.id });
            const problems = result.deletePartner.errors.map((e) => e.message);
            setErrors(problems);
            if (problems.length === 0) {
              done();
              onClose();
            }
          }}
        >
          Delete {partner.code}
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}
