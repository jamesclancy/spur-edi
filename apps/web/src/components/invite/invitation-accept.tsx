'use client';
import { Button, Time } from '@spur/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { InvitationPreviewQuery } from '../../gql/graphql';
import { roleLabel } from '../../lib/admin';
import { GraphQLRequestError } from '../../lib/graphql';
import { AcceptInvitationMutation, INVITATION_UNAVAILABLE } from '../../lib/invitations';
import { clientQuery } from '../client-graphql';

type Preview = NonNullable<InvitationPreviewQuery['invitationPreview']>;

/** The one message for a refused invitation (WP-805 deliverable 3), with a way out. */
export function InvitationUnavailable({ alert = false }: { alert?: boolean }) {
  return (
    <div role={alert ? 'alert' : undefined} className="flex flex-col gap-2">
      <p>{INVITATION_UNAVAILABLE}</p>
      <p>
        <Link href="/" className="underline">
          Go to the console
        </Link>
      </p>
    </div>
  );
}

/**
 * The invitation as the API previews it for the invitee, and the Accept button (WP-805 AC4).
 * Accepting sends the token to the console's own GraphQL route only, with no tenant, and replaces
 * the page with the tenant, so the token's URL leaves the history.
 */
export function InvitationAccept({ token, preview }: { token: string; preview: Preview }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const [failed, setFailed] = useState(false);
  const accept = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const { acceptInvitation } = await clientQuery(AcceptInvitationMutation, null, { token });
      const slug = acceptInvitation.membership?.tenant.slug;
      if (acceptInvitation.errors.length > 0 || slug === undefined) {
        setRefused(true);
        return;
      }
      router.replace(`/t/${slug}`);
    } catch (error) {
      // NOT_FOUND covers every refused token or user: one message, which names no condition.
      if (error instanceof GraphQLRequestError && error.code === 'NOT_FOUND') setRefused(true);
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  if (refused) return <InvitationUnavailable alert />;
  return (
    <div className="flex flex-col gap-4">
      <p>
        You are invited to join <strong>{preview.tenantName}</strong> as{' '}
        <strong>{roleLabel(preview.role)}</strong>.
      </p>
      <p className="text-sm text-fg-muted">
        The invitation expires <Time value={preview.expiresAt} />.
      </p>
      <div>
        <Button onClick={accept} disabled={busy}>
          Accept invitation
        </Button>
      </div>
      {failed && (
        <p role="alert" className="text-sm text-danger">
          The invitation could not be accepted right now. Try again in a moment.
        </p>
      )}
    </div>
  );
}
