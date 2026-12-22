import { graphql } from '../gql';

/** The lineage of an artifact, read from the tracking store so it is current (REQ-API-011). */
export const TraceQuery = graphql(`
  query Trace($artifactId: ID!) {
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
        route {
          id
          code
          name
        }
        channel {
          id
          code
          name
        }
        mappingVersion {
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
