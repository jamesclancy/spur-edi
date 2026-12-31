import { graphql } from '../gql';

// Typed documents for the Routes config screen and the choices the route and rule forms offer
// (WP-515, section 13).

/** What the route and rule forms choose from besides partners: channels and mappings. */
export const RoutingOptionsQuery = graphql(`
  query RoutingOptions {
    channels {
      id
      code
      direction
      scheduleCron
      timezone
    }
    mappings {
      id
      code
      versions {
        id
        version
      }
    }
  }
`);

// REQ-API-007, Q-193: `groups` and `envelopeProfiles` count as 10 each under every partner, so a
// page of 200 with channels and mappings costs 11,683, over the 10,000 limit. Partners are read in
// their own query, 100 a page (6,001), and the loader pages through all of them.
/**
 * The partners, and their groups and envelope profiles, that the route and rule forms offer. The
 * lists leave archived items out (REQ-API-012), but `groups` names archived groups too, so they
 * carry `archivedAt` for the picker to drop them.
 */
export const RoutingPartnersQuery = graphql(`
  query RoutingPartners($after: String) {
    partners(first: 100, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          code
          name
          groups {
            id
            code
            name
            archivedAt
          }
          envelopeProfiles {
            id
            editype
          }
        }
      }
    }
  }
`);

export const ConfigRoutesQuery = graphql(`
  query ConfigRoutes($includeArchived: Boolean = false) {
    routes(includeArchived: $includeArchived) {
      id
      code
      name
      mode
      active
      archivedAt
      settings
      inbound {
        id
        channel {
          id
          code
          scheduleCron
          timezone
          archivedAt
        }
        editype
        messageType
        fixedFromPartner {
          id
          archivedAt
        }
        fixedToPartner {
          id
          archivedAt
        }
        unknownPartnerPolicy
        seq
      }
      outbound {
        id
        channel {
          id
          code
          archivedAt
        }
        editype
        messageType
        toPartner {
          id
          archivedAt
        }
        toGroup {
          id
        }
        testIndicator
        envelopeProfile {
          id
        }
        mergePolicy
        seq
      }
    }
  }
`);

export const UpsertRouteMutation = graphql(`
  mutation UpsertRoute($input: RouteInput!) {
    upsertRoute(input: $input) {
      route {
        id
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const CreateConfigUploadMutation = graphql(`
  mutation CreateConfigUpload($purpose: UploadPurpose!, $filename: String!) {
    createUpload(purpose: $purpose, filename: $filename) {
      uploadKey
      url
      headers
    }
  }
`);

export const DryRunRouteMutation = graphql(`
  mutation DryRunRoute($routeId: ID!, $uploadKey: String!) {
    dryRunRoute(routeId: $routeId, uploadKey: $uploadKey) {
      ok
      documents
      outputs {
        editype
        messageType
        toPartner {
          code
        }
        channel {
          code
        }
        filename
        preview
      }
      issues {
        code
        severity
        message
        path
        line
      }
      error {
        code
        message
      }
    }
  }
`);
