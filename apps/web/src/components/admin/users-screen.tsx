'use client';
import { Button, cn, type FormUserError, focusRing, formatUtc, Input, RoleGate } from '@spur/ui';
import { type FormEvent, useId, useState } from 'react';
import type { AdminMembersQuery, Role } from '../../gql/graphql';
import { failure, ROLE_OPTIONS, roleLabel } from '../../lib/admin';
import {
  InviteUserMutation,
  RemoveMemberMutation,
  SetMemberScopeMutation,
  SetRoleMutation,
} from '../../lib/admin-documents';
import { ConfigDialog } from '../config/config-dialog';
import { useConfigClient } from '../config/use-config-client';
import { UrlDataTable } from '../url-data-table';
import { type InvitationRow, PendingInvitations } from './pending-invitations';
import {
  EMPTY_SCOPE,
  SCOPE_ROLE_NOTE,
  SCOPED_ROLES,
  ScopeEditor,
  type ScopeOption,
  ScopeSummary,
  type ScopeValue,
  scopeInput,
  scopeIsSet,
  scopeValueOf,
} from './scope-editor';

export type MemberRow = AdminMembersQuery['members']['edges'][number]['node'];

export const selectClass = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
  focusRing,
);

/** How the screen names a member: their name, else (also when it is empty) their email. */
const whoOf = (member: MemberRow) => member.user.name || member.user.email;

/**
 * True when removing `member` could leave the tenant without an admin, judged on the rows
 * shown (WP-803 AC5). Another admin on a later page hides the action too, which errs on the
 * safe side; the API refuses the last admin whatever the console shows (#359).
 */
export function isLastAdmin(member: MemberRow, members: readonly MemberRow[]): boolean {
  return member.role === 'ADMIN' && members.filter((m) => m.role === 'ADMIN').length <= 1;
}

/** Roles a member with a partner scope cannot be given (Q-966). */
const refusedWithScope = (role: Role, scoped: boolean) => scoped && !SCOPED_ROLES.has(role);

/**
 * Users (section 14 Users and keys): members with role and partner scope (WP-808), invite by
 * email (WP-805), pending invitations, change role (REQ-WEB-005) and remove (REQ-WEB-014, WP-803).
 */
export function UsersScreen({
  members,
  pageInfo,
  invitations,
  groups = [],
  now,
}: {
  members: MemberRow[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  invitations: InvitationRow[];
  /** The tenant's partner groups, for the scope editor. */
  groups?: ScopeOption[];
  /** The server's time of rendering, to mark expired invitations. */
  now: string;
}) {
  const [changing, setChanging] = useState<{ member: MemberRow; role: Role } | null>(null);
  const [removing, setRemoving] = useState<MemberRow | null>(null);
  const [scoping, setScoping] = useState<MemberRow | null>(null);
  return (
    <RoleGate capability="manageUsers">
      <div className="mt-4 flex flex-col gap-6">
        <InviteForm groups={groups} />
        <PendingInvitations invitations={invitations} now={now} />
        <UrlDataTable<MemberRow>
          caption="Members"
          rows={members}
          pageInfo={pageInfo}
          columns={[
            {
              id: 'name',
              header: 'Name',
              cell: ({ row }) => row.original.user.name ?? '—',
            },
            { id: 'email', header: 'Email', cell: ({ row }) => row.original.user.email },
            { id: 'role', header: 'Role', cell: ({ row }) => roleLabel(row.original.role) },
            {
              id: 'scope',
              header: 'Scope',
              cell: ({ row }) => <ScopeSummary scope={row.original.scope} />,
            },
            {
              id: 'change',
              header: 'Change role',
              cell: ({ row }) => (
                <RoleSelect
                  member={row.original}
                  onPick={(role) => setChanging({ member: row.original, role })}
                />
              ),
            },
            {
              id: 'editScope',
              header: 'Edit scope',
              cell: ({ row }) =>
                SCOPED_ROLES.has(row.original.role) ? (
                  <Button
                    variant="secondary"
                    aria-label={`Edit scope for ${whoOf(row.original)}`}
                    onClick={() => setScoping(row.original)}
                  >
                    Edit scope
                  </Button>
                ) : null,
            },
            {
              id: 'remove',
              header: 'Remove',
              cell: ({ row }) =>
                isLastAdmin(row.original, members) ? null : (
                  <Button
                    variant="secondary"
                    aria-label={`Remove ${whoOf(row.original)}`}
                    onClick={() => setRemoving(row.original)}
                  >
                    Remove
                  </Button>
                ),
            },
          ]}
        />
        {removing && <ConfirmRemove member={removing} onClose={() => setRemoving(null)} />}
        {scoping && (
          <ScopeDialog member={scoping} groups={groups} onClose={() => setScoping(null)} />
        )}
        {changing && (
          <ConfirmRole
            member={changing.member}
            role={changing.role}
            onClose={() => setChanging(null)}
          />
        )}
      </div>
    </RoleGate>
  );
}

function RoleSelect({ member, onPick }: { member: MemberRow; onPick(role: Role): void }) {
  const id = useId();
  const [role, setRole] = useState<Role>(member.role);
  const who = whoOf(member);
  const scoped = member.scope != null;
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="sr-only">
        New role for {who}
      </label>
      <select
        id={id}
        value={role}
        className={selectClass}
        onChange={(e) => setRole(e.target.value as Role)}
      >
        {ROLE_OPTIONS.map((r) => (
          // AC2: Admin and Developer cannot be scoped (Q-966); clear the scope first.
          <option key={r.value} value={r.value} disabled={refusedWithScope(r.value, scoped)}>
            {r.label}
          </option>
        ))}
      </select>
      <Button
        variant="secondary"
        aria-label={`Change role for ${who}`}
        disabled={role === member.role}
        onClick={() => onPick(role)}
      >
        Change
      </Button>
    </div>
  );
}

/**
 * Invite by email with a role (CR-089): a verified user becomes a member at once; anyone else gets
 * an email with a single-use link.
 */
function InviteForm({ groups }: { groups: ScopeOption[] }) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [role, setRole] = useState<Role>('VIEWER');
  const [scope, setScope] = useState<ScopeValue>(EMPTY_SCOPE);
  // Remounts the scope editor after an invite, which clears its partner search.
  const [editorKey, setEditorKey] = useState(0);
  const scoped = scopeIsSet(scope);
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email') ?? '').trim();
    setStatus(null);
    if (email === '') {
      setErrors([{ field: ['email'], code: 'CONFIG_INVALID', message: 'Enter an email address' }]);
      form.querySelector<HTMLInputElement>('[name="email"]')?.focus();
      return;
    }
    setBusy(true);
    try {
      // Q-1042: no scope argument without a scope, so an existing member's scope is kept.
      const input = SCOPED_ROLES.has(role) ? scopeInput(scope) : null;
      const { inviteUser } = await send(
        InviteUserMutation,
        input ? { email, role, scope: input } : { email, role },
      );
      setErrors(inviteUser.errors);
      const { membership, invitation } = inviteUser;
      if (inviteUser.errors.length === 0 && (membership || invitation)) {
        setStatus(
          membership
            ? `${membership.user.email} is now ${roleLabel(membership.role)}`
            : `Invitation sent to ${invitation?.email}. The link works until ${formatUtc(new Date(invitation?.expiresAt ?? 0))}.`,
        );
        form.reset();
        setRole('VIEWER');
        setScope(EMPTY_SCOPE);
        setEditorKey((k) => k + 1);
        done();
      } else {
        form.querySelector<HTMLInputElement>('[name="email"]')?.focus();
      }
    } catch (error) {
      setErrors([failure(error, 'The invite')]);
    } finally {
      setBusy(false);
    }
  };
  const emailError = errors.find((e) => e.field?.[0] === 'email')?.message;
  const other = errors.filter((e) => e.field?.[0] !== 'email');
  return (
    <form
      aria-labelledby={`${id}-title`}
      onSubmit={submit}
      noValidate
      className="flex flex-col gap-2"
    >
      <h2 id={`${id}-title`} className="text-lg font-semibold">
        Invite a user
      </h2>
      <p className="text-sm text-fg-muted">
        Someone who already uses Spur joins at once. Anyone else gets an email with a link that
        works once, for 7 days, and only when they sign in with that email address.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-email`}>Email</label>
          <Input
            id={`${id}-email`}
            name="email"
            type="email"
            autoComplete="off"
            aria-invalid={emailError ? true : undefined}
            aria-describedby={emailError ? `${id}-email-error` : undefined}
          />
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-role`}>Role</label>
          <select
            id={`${id}-role`}
            name="role"
            value={role}
            onChange={(e) => setRole(e.target.value as Role)}
            className={selectClass}
          >
            {ROLE_OPTIONS.map((r) => (
              // AC2: Admin and Developer cannot be scoped (Q-966).
              <option key={r.value} value={r.value} disabled={refusedWithScope(r.value, scoped)}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" disabled={busy}>
          Invite
        </Button>
      </div>
      {SCOPED_ROLES.has(role) ? (
        <ScopeEditor key={editorKey} value={scope} onChange={setScope} groups={groups} />
      ) : (
        <p className="text-sm text-fg-muted">
          {roleLabel(role)}s cover the whole tenant. {SCOPE_ROLE_NOTE}
        </p>
      )}
      {emailError && (
        <p id={`${id}-email-error`} role="alert" className="text-sm text-danger">
          {emailError}
        </p>
      )}
      {other.length > 0 && (
        <ul role="alert" className="text-sm text-danger">
          {other.map((e) => (
            <li key={e.message}>{e.message}</li>
          ))}
        </ul>
      )}
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
    </form>
  );
}

/** Confirmation before `setRole` (section 14: change role with a confirmation). */
function ConfirmRole({
  member,
  role,
  onClose,
}: {
  member: MemberRow;
  role: Role;
  onClose(): void;
}) {
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const who = whoOf(member);
  const confirm = async () => {
    setBusy(true);
    try {
      const { setRole } = await send(SetRoleMutation, { userId: member.user.id, role });
      setErrors(setRole.errors);
      if (setRole.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'The role change')]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfigDialog
      title={`Change role for ${who}`}
      description={`${who} is ${roleLabel(member.role)}. Change their role to ${roleLabel(role)}? The change is audited.`}
      open
      onOpenChange={onClose}
    >
      {errors.length > 0 && (
        <ul role="alert" className="mb-3 text-sm text-danger">
          {errors.map((e) => (
            <li key={e.message}>{e.message}</li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Button onClick={confirm} disabled={busy}>
          Change to {roleLabel(role)}
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}

/** Confirmation naming the member before `removeMember` (CR-087, REQ-WEB-014). */
function ConfirmRemove({ member, onClose }: { member: MemberRow; onClose(): void }) {
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const who = whoOf(member);
  const confirm = async () => {
    setBusy(true);
    try {
      const { removeMember } = await send(RemoveMemberMutation, { userId: member.user.id });
      setErrors(removeMember.errors);
      if (removeMember.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'The removal')]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfigDialog
      title={`Remove ${who}`}
      description={`Remove ${who} from this tenant? They lose access on their next request, and the API keys they created in this tenant are revoked. The removal is audited.`}
      open
      onOpenChange={onClose}
    >
      {errors.length > 0 && (
        <ul role="alert" className="mb-3 text-sm text-danger">
          {errors.map((e) => (
            <li key={e.message}>{e.message}</li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Button onClick={confirm} disabled={busy}>
          Remove member
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}

/**
 * Sets or clears a member's partner scope with `setMemberScope` (WP-808 AC1). Saving with nothing
 * chosen, or "Clear scope", gives the member the whole tenant again.
 */
function ScopeDialog({
  member,
  groups,
  onClose,
}: {
  member: MemberRow;
  groups: ScopeOption[];
  onClose(): void;
}) {
  const { send, done } = useConfigClient();
  const [value, setValue] = useState<ScopeValue>(() => scopeValueOf(member.scope));
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const who = whoOf(member);
  const save = async (next: ScopeValue) => {
    setBusy(true);
    try {
      const { setMemberScope } = await send(SetMemberScopeMutation, {
        userId: member.user.id,
        scope: scopeInput(next),
      });
      setErrors(setMemberScope.errors);
      if (setMemberScope.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'The scope change')]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfigDialog
      title={`Scope for ${who}`}
      description={`${who} is ${roleLabel(member.role)}. The change applies from their next request and is audited.`}
      open
      onOpenChange={onClose}
    >
      {errors.length > 0 && (
        <ul role="alert" className="mb-3 text-sm text-danger">
          {errors.map((e) => (
            <li key={e.message}>{e.message}</li>
          ))}
        </ul>
      )}
      <ScopeEditor value={value} onChange={setValue} groups={groups} />
      <div className="mt-3 flex gap-2">
        <Button onClick={() => save(value)} disabled={busy}>
          Save scope
        </Button>
        {member.scope != null && (
          <Button variant="secondary" onClick={() => save(EMPTY_SCOPE)} disabled={busy}>
            Clear scope
          </Button>
        )}
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}
