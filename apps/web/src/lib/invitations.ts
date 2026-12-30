import { graphql } from '../gql';

// Email invitations in the console (WP-805, CR-089, REQ-SEC-014).

/** A token as the API issues it: 32 random bytes, base64url (CR-089 section 3). */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** True when `token` could be an invitation token; anything else is not sent to the API. */
export const isInvitationToken = (token: string): boolean => TOKEN.test(token);

/**
 * The one message for every refused invitation: wrong, used, revoked or expired token, or
 * another account (WP-805 deliverable 3). It never says which condition failed.
 */
export const INVITATION_UNAVAILABLE =
  'This invitation cannot be used. An invitation works once, for a limited time, and only for ' +
  'the email address it was sent to. Ask an administrator of the tenant for a new one.';

/** True for an expiry at or before `now`; the list still shows such invitations (Q-1014 point 3). */
export const isExpired = (expiresAt: string, now: string): boolean =>
  Date.parse(expiresAt) <= Date.parse(now);

export const AdminInvitationsQuery = graphql(`
  query AdminInvitations {
    invitations {
      id
      email
      role
      createdAt
      expiresAt
      invitedBy {
        id
        name
        email
      }
      scope {
        partners {
          id
          code
          name
        }
        partnerGroups {
          id
          code
          name
        }
      }
    }
  }
`);

export const ResendInvitationMutation = graphql(`
  mutation ResendInvitation($id: ID!) {
    resendInvitation(id: $id) {
      invitation {
        id
        email
        expiresAt
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const RevokeInvitationMutation = graphql(`
  mutation RevokeInvitation($id: ID!) {
    revokeInvitation(id: $id) {
      deletedId
      errors {
        field
        code
        message
      }
    }
  }
`);

/** Signed-in invitee only; every other caller gets NOT_FOUND (Q-1014 point 2). */
export const InvitationPreviewQuery = graphql(`
  query InvitationPreview($token: String!) {
    invitationPreview(token: $token) {
      tenantName
      role
      expiresAt
    }
  }
`);

export const AcceptInvitationMutation = graphql(`
  mutation AcceptInvitation($token: String!) {
    acceptInvitation(token: $token) {
      membership {
        role
        tenant {
          slug
        }
      }
      errors {
        field
        code
        message
      }
    }
  }
`);
