import { graphql } from '../gql';

// Typed documents for the Routes config screen and the choices the route and rule forms offer
// (WP-515, section 13).

/** What the route and rule forms choose from: channels, partners, groups, profiles, mappings. */
export const RoutingOptionsQuery = graphql(`
  query RoutingOptions {
    channels {
      id
      code
      direction
      scheduleCron
      timezone
    }
    partners(first: 200) {
      edges {
        node {
          id
          code
          name
          groups {
            id
            code
            name
          }
          envelopeProfiles {
            id
            editype
          }
        }
      }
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

export const ConfigRoutesQuery = graphql(`
  query ConfigRoutes {
    routes {
      id
      code
      name
      mode
      active
      settings
      inbound {
        id
        channel {
          id
          code
          scheduleCron
          timezone
        }
        editype
        messageType
        fixedFromPartner {
          id
        }
        fixedToPartner {
          id
        }
        unknownPartnerPolicy
        seq
      }
      outbound {
        id
        channel {
          id
          code
        }
        editype
        messageType
        toPartner {
          id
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
