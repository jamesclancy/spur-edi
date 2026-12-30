import type { Metadata } from 'next';
import {
  InvitationAccept,
  InvitationUnavailable,
} from '../../../components/invite/invitation-accept';
import { GraphQLRequestError } from '../../../lib/graphql';
import { InvitationPreviewQuery, isInvitationToken } from '../../../lib/invitations';
import { serverQuery } from '../../../server/graphql';

// WP-805 AC5: a fixed title, never the token; proxy.ts also sends `Referrer-Policy: no-referrer`.
export const metadata: Metadata = { title: 'Invitation', referrer: 'no-referrer' };

type Props = { params: Promise<{ token: string }> };

/** The preview, or null for the API's NOT_FOUND, which covers every refused token or user. */
async function previewOf(token: string) {
  try {
    return (await serverQuery(InvitationPreviewQuery, { token })).invitationPreview;
  } catch (error) {
    if (error instanceof GraphQLRequestError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

/**
 * `/invite/[token]` (section 14 Invitation, REQ-SEC-014), outside tenant scope. proxy.ts sends a
 * signed-out visitor to sign-in and back here (AC3); a signed-in one sees the preview and accepts
 * (AC4). A malformed token is never sent to the API.
 */
export default async function InvitationPage({ params }: Props) {
  const { token } = await params;
  const preview = isInvitationToken(token) ? await previewOf(token) : null;
  return (
    <main id="main" className="mx-auto flex max-w-xl flex-col gap-4 p-8">
      <h1 className="text-2xl font-semibold">Invitation</h1>
      {preview ? <InvitationAccept token={token} preview={preview} /> : <InvitationUnavailable />}
    </main>
  );
}
