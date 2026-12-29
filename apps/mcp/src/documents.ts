import { graphql } from './gql/gql.ts';

// The operations the MCP tools send (WP-816). Each is a persisted document: the server sends its
// hash only, and persisted-documents.json lists it (REQ-API-006, REQ-MCP-004). None selects a
// payload field (`tree`, `downloadUrl`, test case download URLs): the manifest contract test fails
// the build otherwise, unless the operation is on the payload-tool allowlist (Q-957, CR-094).

export const SearchDocumentsQuery = graphql(`
  query McpSearchDocuments($filter: ArtifactFilter!, $first: Int, $after: String) {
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
          fromPartner {
            code
          }
          toPartner {
            code
          }
          businessRef
          controlRef
          filename
          test
          error {
            code
            severity
            retryable
          }
          createdAt
        }
      }
    }
  }
`);

export const GetDocumentQuery = graphql(`
  query McpGetDocument($id: ID!) {
    artifact(id: $id) {
      id
      kind
      direction
      stage
      status
      editype
      messageType
      fromPartner {
        code
        name
      }
      toPartner {
        code
        name
      }
      businessRef
      controlRef
      filename
      byteSize
      test
      ackState
      ackDueAt
      route {
        code
      }
      channel {
        code
      }
      run {
        id
        status
      }
      error {
        code
        message
        severity
        retryable
        help
        tenantCode
        details
      }
      events {
        at
        level
        code
        message
      }
      createdAt
      updatedAt
    }
  }
`);

export const GetTraceQuery = graphql(`
  query McpGetTrace($artifactId: ID!) {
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
        messageType
        businessRef
        filename
        error {
          code
          retryable
        }
      }
      edges {
        parentId
        childId
      }
    }
  }
`);
