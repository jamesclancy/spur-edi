'use client';
import { Button, type FormUserError, StatusBadge, Time } from '@spur/ui';
import { useId, useState } from 'react';
import type { AdminInvitationsQuery } from '../../gql/graphql';
import { failure, roleLabel } from '../../lib/admin';
import {
  isExpired,
  ResendInvitationMutation,
  RevokeInvitationMutation,
} from '../../lib/invitations';
import { ConfigDialog } from '../config/config-dialog';
import { useConfigClient } from '../config/use-config-client';
import { UrlDataTable } from '../url-data-table';
import { ScopeSummary } from './scope-editor';

export type InvitationRow = AdminInvitationsQuery['invitations'][number];

/** The API's messages, as a list announced when it appears. */
function Errors({ errors }: { errors: FormUserError[] }) {
  if (errors.length === 0) return null;
  return (
    <ul role="alert" className="text-sm text-danger">
      {errors.map((e) => (
        <li key={e.message}>{e.message}</li>
      ))}
    </ul>
  );
}

/**
 * Pending invitations of the tenant (WP-805 AC1, REQ-WEB-014) with their expiry; expired ones stay
 * listed so the admin can resend or revoke them (Q-1014 point 3). The parent's RoleGate keeps the
 * list from non-admins (AC2), and the page fetches it only for admins.
 */
export function PendingInvitations({
  invitations,
  now,
}: {
  invitations: InvitationRow[];
  /** When the page was rendered, from the server's Clock (REQ-CON-006). */
  now: string;
}) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<InvitationRow | null>(null);
  const resend = async (row: InvitationRow) => {
    setBusy(row.id);
    setErrors([]);
    setStatus(null);
    try {
      const { resendInvitation } = await send(ResendInvitationMutation, { id: row.id });
      setErrors(resendInvitation.errors);
      if (resendInvitation.errors.length === 0) {
        setStatus(`A new link was sent to ${row.email}; the old link no longer works.`);
        done();
      }
    } catch (error) {
      setErrors([failure(error, 'The resend')]);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-2">
      <h2 id={`${id}-title`} className="text-lg font-semibold">
        Pending invitations
      </h2>
      {invitations.length === 0 ? (
        <p className="text-sm text-fg-muted">No pending invitations.</p>
      ) : (
        <UrlDataTable<InvitationRow>
          caption="Pending invitations"
          prefix="inv"
          rows={invitations}
          pageInfo={{ hasNextPage: false }}
          columns={[
            { id: 'email', header: 'Email', cell: ({ row }) => row.original.email },
            { id: 'role', header: 'Role', cell: ({ row }) => roleLabel(row.original.role) },
            {
              id: 'scope',
              header: 'Scope',
              cell: ({ row }) => <ScopeSummary scope={row.original.scope} />,
            },
            {
              id: 'invitedBy',
              header: 'Invited by',
              cell: ({ row }) =>
                row.original.invitedBy?.name || row.original.invitedBy?.email || '—',
            },
            {
              id: 'expiresAt',
              header: 'Expires',
              cell: ({ row }) => (
                <span className="flex items-center gap-2">
                  <Time value={row.original.expiresAt} />
                  {isExpired(row.original.expiresAt, now) && (
                    <StatusBadge tone="warning">Expired</StatusBadge>
                  )}
                </span>
              ),
            },
            {
              id: 'actions',
              header: 'Actions',
              cell: ({ row }) => (
                <span className="flex gap-2">
                  <Button
                    variant="secondary"
                    aria-label={`Resend invitation to ${row.original.email}`}
                    disabled={busy !== null}
                    onClick={() => resend(row.original)}
                  >
                    Resend
                  </Button>
                  <Button
                    variant="secondary"
                    aria-label={`Revoke invitation to ${row.original.email}`}
                    onClick={() => setRevoking(row.original)}
                  >
                    Revoke
                  </Button>
                </span>
              ),
            },
          ]}
        />
      )}
      <Errors errors={errors} />
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
      {revoking && <ConfirmRevoke invitation={revoking} onClose={() => setRevoking(null)} />}
    </section>
  );
}

/** Confirmation naming the email before `revokeInvitation`. */
function ConfirmRevoke({ invitation, onClose }: { invitation: InvitationRow; onClose(): void }) {
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    try {
      const { revokeInvitation } = await send(RevokeInvitationMutation, { id: invitation.id });
      setErrors(revokeInvitation.errors);
      if (revokeInvitation.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'The revocation')]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfigDialog
      title="Revoke invitation"
      description={`Revoke the invitation to ${invitation.email}? The link in the email stops working. The revocation is audited.`}
      open
      onOpenChange={onClose}
    >
      <div className="mb-3">
        <Errors errors={errors} />
      </div>
      <div className="flex gap-2">
        <Button onClick={confirm} disabled={busy}>
          Revoke invitation
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}
