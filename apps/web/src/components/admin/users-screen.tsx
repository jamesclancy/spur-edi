'use client';
import { Button, cn, type FormUserError, focusRing, Input, RoleGate } from '@spur/ui';
import { type FormEvent, useId, useState } from 'react';
import type { AdminMembersQuery, Role } from '../../gql/graphql';
import { ROLE_OPTIONS, roleLabel } from '../../lib/admin';
import { InviteUserMutation, SetRoleMutation } from '../../lib/admin-documents';
import { ConfigDialog } from '../config/config-dialog';
import { useConfigClient } from '../config/use-config-client';
import { UrlDataTable } from '../url-data-table';

export type MemberRow = AdminMembersQuery['members']['edges'][number]['node'];

export const selectClass = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
  focusRing,
);

const failure = (error: unknown, action: string): FormUserError => ({
  field: null,
  code: 'INTERNAL',
  message: error instanceof Error ? error.message : `${action} failed`,
});

/** Users (section 14 Users and keys): members with role, invite, change role (REQ-WEB-005). */
export function UsersScreen({
  members,
  pageInfo,
}: {
  members: MemberRow[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
}) {
  const [changing, setChanging] = useState<{ member: MemberRow; role: Role } | null>(null);
  return (
    <RoleGate capability="manageUsers">
      <div className="mt-4 flex flex-col gap-6">
        <InviteForm />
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
              id: 'change',
              header: 'Change role',
              cell: ({ row }) => (
                <RoleSelect
                  member={row.original}
                  onPick={(role) => setChanging({ member: row.original, role })}
                />
              ),
            },
          ]}
        />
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
  const who = member.user.name ?? member.user.email;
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
          <option key={r.value} value={r.value}>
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

/** Invite by email with a role (Q-072: only people who have signed in once; no email is sent). */
function InviteForm() {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email') ?? '').trim();
    const role = String(data.get('role') ?? 'VIEWER') as Role;
    setStatus(null);
    if (email === '') {
      setErrors([{ field: ['email'], code: 'CONFIG_INVALID', message: 'Enter an email address' }]);
      form.querySelector<HTMLInputElement>('[name="email"]')?.focus();
      return;
    }
    setBusy(true);
    try {
      const { inviteUser } = await send(InviteUserMutation, { email, role });
      setErrors(inviteUser.errors);
      if (inviteUser.errors.length === 0 && inviteUser.membership) {
        setStatus(
          `${inviteUser.membership.user.email} is now ${roleLabel(inviteUser.membership.role)}`,
        );
        form.reset();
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
        The person must have signed in to Spur once. No email is sent.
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
          <select id={`${id}-role`} name="role" defaultValue="VIEWER" className={selectClass}>
            {ROLE_OPTIONS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" disabled={busy}>
          Invite
        </Button>
      </div>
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
  const who = member.user.name ?? member.user.email;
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
