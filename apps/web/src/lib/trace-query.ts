import { graphql } from '../gql';

/** The lineage of an artifact, read from the tracking store so it is current (REQ-API-011). */
export const TraceQuery = graphql(`
  query Trace($artifactId: ID!, $scoped: Boolean!) {
    trace(artifactId: $artifactId) {
      root {
        id
      }
      nodes {
        id
        kind
        direction
        stage
        status
        editype
        messageType
        businessRef
        controlRef
        test
        filename
        byteSize
        ackState
        ackDueAt
        createdAt
        updatedAt
        fromPartner {
          id
          code
          name
        }
        toPartner {
          id
          code
          name
        }
        route @skip(if: $scoped) {
          id
          code
          name
        }
        channel @skip(if: $scoped) {
          id
          code
          name
        }
        mappingVersion @skip(if: $scoped) {
          id
          version
          status
          mapping {
            id
            name
          }
        }
        run {
          id
          status
          trigger
        }
        error {
          code
          message
          severity
          retryable
          help
        }
        events {
          at
          level
          code
          message
        }
      }
      edges {
        parentId
        childId
      }
    }
  }
`);

/**
 * A presigned payload URL. Asked for only when an operator presses Download, because every call
 * is audited (REQ-API-005, REQ-SEC-008).
 */
export const ArtifactDownloadQuery = graphql(`
  query ArtifactDownload($id: ID!) {
    artifact(id: $id) {
      id
      downloadUrl
    }
  }
`);

/** The parsed tree of a document, asked for only when an operator opens the tree view. */
export const ArtifactTreeQuery = graphql(`
  query ArtifactTree($id: ID!) {
    artifact(id: $id) {
      id
      tree
    }
  }
`);

// SPEC-Q-1048: the Trace landing page (WP-843). Every role may run these, so they ask for no
// payload field (`downloadUrl`, `tree`). Each row has the same fields: what identifies an
// artifact, with partner names. (Not a fragment: the persisted manifest holds operations only.)

/**
 * The palette's three searches with 20 results each, and, when the text is a UUID, the artifact
 * itself from the tracking store (REQ-API-011, REQ-WEB-010). `byFile` is skipped for text with no
 * letter or digit, which the filename filter refuses.
 */
export const TraceSearchQuery = graphql(`
  query TraceSearch(
    $q: String!
    $from: DateTime!
    $to: DateTime!
    $byFile: Boolean!
    $id: ID!
    $byId: Boolean!
  ) {
    byRef: artifacts(filter: { businessRef: $q, from: $from, to: $to }, first: 20) {
      pageInfo {
        hasNextPage
      }
      edges {
        node {
          id
          kind
          direction
          status
          businessRef
          controlRef
          filename
          createdAt
          fromPartner {
            id
            code
            name
          }
          toPartner {
            id
            code
            name
          }
        }
      }
    }
    byControl: artifacts(filter: { controlRef: $q, from: $from, to: $to }, first: 20) {
      pageInfo {
        hasNextPage
      }
      edges {
        node {
          id
          kind
          direction
          status
          businessRef
          controlRef
          filename
          createdAt
          fromPartner {
            id
            code
            name
          }
          toPartner {
            id
            code
            name
          }
        }
      }
    }
    byFile: artifacts(filter: { filename: $q, from: $from, to: $to }, first: 20)
      @include(if: $byFile) {
      pageInfo {
        hasNextPage
      }
      edges {
        node {
          id
          kind
          direction
          status
          businessRef
          controlRef
          filename
          createdAt
          fromPartner {
            id
            code
            name
          }
          toPartner {
            id
            code
            name
          }
        }
      }
    }
    byId: artifact(id: $id) @include(if: $byId) {
      id
      kind
      direction
      status
      businessRef
      controlRef
      filename
      createdAt
      fromPartner {
        id
        code
        name
      }
      toPartner {
        id
        code
        name
      }
    }
  }

`);

/** The 10 newest inbound files, with the Inbound screen's filter (section 14). */
export const TraceRecentFilesQuery = graphql(`
  query TraceRecentFiles($from: DateTime!, $to: DateTime!) {
    artifacts(filter: { kind: FILE, direction: IN, from: $from, to: $to }, first: 10) {
      edges {
        node {
          id
          kind
          direction
          status
          businessRef
          controlRef
          filename
          createdAt
          fromPartner {
            id
            code
            name
          }
          toPartner {
            id
            code
            name
          }
        }
      }
    }
  }
`);
