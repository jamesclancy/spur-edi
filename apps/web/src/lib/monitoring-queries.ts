import { graphql } from '../gql';

/** One page of artifacts for a monitoring list (REQ-WEB-005, REQ-API-011). */
export const ArtifactListQuery = graphql(`
  query ArtifactList($filter: ArtifactFilter!, $first: Int, $after: String, $scoped: Boolean!) {
    artifacts(filter: $filter, first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          kind
          direction
          stage
          status
          editype
          messageType
          businessRef
          controlRef
          filename
          byteSize
          createdAt
          ackState
          ackDueAt
          fromPartner {
            id
            code
          }
          toPartner {
            id
            code
          }
          channel @skip(if: $scoped) {
            id
            code
          }
          error {
            code
            message
            details
          }
          mappingVersion @skip(if: $scoped) {
            id
            version
            mapping {
              id
            }
          }
        }
      }
    }
  }
`);

/** The presigned URL for one artifact, fetched only on click since every call is audited. */
export const ArtifactDownloadQuery = graphql(`
  query ArtifactDownload($id: ID!) {
    artifact(id: $id) {
      id
      downloadUrl
    }
  }
`);

export const RetryArtifactsMutation = graphql(`
  mutation RetryArtifacts($ids: [ID!]!, $scoped: Boolean!) {
    retryArtifacts(ids: $ids) {
      run {
        id
        trigger
        status
        counts @skip(if: $scoped) {
          pending
          ok
          error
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

export const ReprocessArtifactsMutation = graphql(`
  mutation ReprocessArtifacts($ids: [ID!]!, $scoped: Boolean!) {
    reprocessArtifacts(ids: $ids) {
      run {
        id
        trigger
        status
        counts @skip(if: $scoped) {
          pending
          ok
          error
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

export const DiscardArtifactsMutation = graphql(`
  mutation DiscardArtifacts($ids: [ID!]!, $reason: String!) {
    discardArtifacts(ids: $ids, reason: $reason) {
      affected
      errors {
        field
        code
        message
      }
    }
  }
`);

/** Everything the Dashboard shows (section 14, Q-078). */
export const DashboardQuery = graphql(`
  query Dashboard(
    $from: DateTime!
    $to: DateTime!
    $bucket: StatsBucket!
    $scoped: Boolean!
  ) {
    stats(from: $from, to: $to, bucket: $bucket) {
      totals {
        filesReceived
        documents
        filesSent
        errors
        ackOverdue
      }
      series {
        at
        filesReceived
        documents
        filesSent
        errors
      }
      errorsByCode {
        key
        count
      }
    }
    channels @skip(if: $scoped) {
      id
      code
      name
      direction
      active
      lastSuccessAt
    }
    runs(first: 5) @skip(if: $scoped) {
      edges {
        node {
          id
          trigger
          status
          startedAt
          endedAt
          route {
            id
            code
          }
          counts {
            pending
            ok
            error
          }
        }
      }
    }
  }
`);

/** Artifacts by business reference, control number or filename (REQ-WEB-010). */
export const PaletteArtifactsQuery = graphql(`
  query PaletteArtifacts($q: String!, $from: DateTime!, $to: DateTime!) {
    byRef: artifacts(filter: { businessRef: $q, from: $from, to: $to }, first: 5) {
      edges {
        node {
          id
          kind
          direction
          businessRef
          controlRef
          filename
        }
      }
    }
    byControl: artifacts(filter: { controlRef: $q, from: $from, to: $to }, first: 5) {
      edges {
        node {
          id
          kind
          direction
          businessRef
          controlRef
          filename
        }
      }
    }
    byFile: artifacts(filter: { filename: $q, from: $from, to: $to }, first: 5) {
      edges {
        node {
          id
          kind
          direction
          businessRef
          controlRef
          filename
        }
      }
    }
  }
`);

/**
 * Partners whose code or name contains the text, searched on the server as the user types, so a
 * tenant with more partners than one page still finds every one (REQ-WEB-010, REQ-API-007).
 */
export const PalettePartnersQuery = graphql(`
  query PalettePartners($q: String!) {
    partners(filter: { search: $q }, first: 5) {
      edges {
        node {
          id
          code
          name
        }
      }
    }
  }
`);

/**
 * The other config items the palette jumps to; fetched once per open and matched in the browser.
 * Partners can outgrow one page, so they come from PalettePartnersQuery instead.
 */
export const PaletteConfigQuery = graphql(`
  query PaletteConfig {
    channels {
      id
      code
      name
    }
    routes {
      id
      code
      name
    }
    translationRules {
      id
      fromEditype
      fromMessageType
    }
    grammars {
      id
      editype
      messageType
      title
    }
    mappings {
      id
      code
      name
    }
    codeLists {
      id
      code
      name
    }
  }
`);

/**
 * The list screens' partner filter (WP-856): partners whose code or name contains the text,
 * searched on the server so a tenant with more partners than one page still finds every one.
 */
export const PartnerPickerSearchQuery = graphql(`
  query PartnerPickerSearch($search: String!) {
    partners(filter: { search: $search }, first: 10) {
      edges {
        node {
          id
          code
          name
        }
      }
    }
  }
`);

/** The partner a list screen's URL filters on, so the partner filter can show its code and name. */
export const PartnerPickerPartnerQuery = graphql(`
  query PartnerPickerPartner($id: ID!) {
    partner(id: $id) {
      id
      code
      name
    }
  }
`);
