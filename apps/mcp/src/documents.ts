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

// WP-817: the remaining read tools and the resources. Each tool or resource sends one of these.
// Each stays under the API's query cost limit at a page of 200 (REQ-API-007): a plain list counts
// 10, so McpListPartners leaves out the partner's groups, which list_partner_groups gives.

export const ListRunsQuery = graphql(`
  query McpListRuns($filter: RunFilter, $first: Int, $after: String) {
    runs(filter: $filter, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node { ...McpRun } }
    }
  }
  fragment McpRun on Run {
    id trigger status startedAt endedAt
    route { id code }
    counts { pending ok error }
  }
`);

export const GetRunQuery = graphql(`
  query McpGetRun($id: ID!) {
    run(id: $id) { ...McpRun }
  }
`);

export const GetStatsQuery = graphql(`
  query McpGetStats($from: DateTime!, $to: DateTime!, $bucket: StatsBucket!) {
    stats(from: $from, to: $to, bucket: $bucket) {
      from to bucket
      totals { filesReceived documents filesSent errors ackOverdue }
      series { at filesReceived documents filesSent errors }
      errorsByCode { key count }
    }
  }
`);

export const ListPartnersQuery = graphql(`
  query McpListPartners($filter: PartnerFilter, $first: Int, $after: String) {
    partners(filter: $filter, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id code name isSelf active ackSlaMinutes
          identifiers { standard qualifier value }
        }
      }
    }
  }
`);

export const ListPartnerGroupsQuery = graphql(`
  query McpListPartnerGroups($filter: PartnerGroupFilter, $first: Int, $after: String) {
    partnerGroups(filter: $filter, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node { id code name members { id code } } }
    }
  }
`);

export const ListChannelsQuery = graphql(`
  query McpListChannels($direction: Direction) {
    channels(direction: $direction) {
      id code name direction type active hasSecret scheduleCron timezone
      lastSuccessAt consecutiveFailures lastErrorCode
    }
  }
`);

export const ListRoutesQuery = graphql(`
  query McpListRoutes {
    routes {
      id code name mode active
      inbound {
        seq editype messageType unknownPartnerPolicy
        channel { code }
        fixedFromPartner { code }
        fixedToPartner { code }
      }
      outbound {
        seq editype messageType testIndicator
        channel { code }
        toPartner { code }
        toGroup { code }
      }
    }
  }
`);

export const ListTranslationRulesQuery = graphql(`
  query McpListTranslationRules($filter: RuleFilter) {
    translationRules(filter: $filter) { ...McpRule }
  }
  fragment McpRule on TranslationRule {
    id fromEditype fromMessageType alt priority active
    fromPartner { code }
    fromGroup { code }
    toPartner { code }
    toGroup { code }
    mapping { id code }
    pinnedVersion { version }
  }
`);

export const ResolveTranslationQuery = graphql(`
  query McpResolveTranslation($input: ResolveTranslationInput!) {
    resolveTranslation(input: $input) {
      rule { ...McpRule }
      score
      candidates { score rule { ...McpRule } }
      errorCode
    }
  }
`);

export const ExplainErrorQuery = graphql(`
  query McpExplainError($id: ID!) {
    artifact(id: $id) {
      id status
      error { code message severity retryable tenantCode details }
    }
  }
`);

// Four layers, as deep as the console's grammar page reads; the last `extends { id }` tells a
// deeper chain apart, which the resource refuses rather than documents in part.
export const GrammarDocsQuery = graphql(`
  query McpGrammarDocs($id: ID!) {
    grammar(id: $id) {
      ...McpGrammarLayer
      extends {
        ...McpGrammarLayer
        extends {
          ...McpGrammarLayer
          extends { ...McpGrammarLayer extends { id } }
        }
      }
    }
  }
  fragment McpGrammarLayer on Grammar {
    id editype messageType version status shared title description body
  }
`);

export const MappingSourceQuery = graphql(`
  query McpMappingSource($id: ID!) {
    mapping(id: $id) {
      id code name fromEditype fromMessageType toEditype toMessageType
      currentVersion { id version status sdkVersion sourceHash source createdAt }
    }
  }
`);

// WP-818: the write tools (REQ-MCP-007, Q-955). Only these three mutations are ever sent, each
// after the human confirmed the exact call; the manifest contract test fails the build when any
// other mutation field appears. McpMe reads the caller's own effective role (CR-115), which decides
// whether the write tools are offered.

/**
 * WP-819: the tenants the hosted server's caller belongs to, asked once with the caller's token
 * when a session starts; the session is bound to the one the client names (REQ-MCP-003).
 */
export const SessionTenantsQuery = graphql(`
  query McpSessionTenants { me { memberships { tenant { id slug } } } }
`);

export const MeRoleQuery = graphql(`
  query McpMe { me { role } }
`);

export const RetryDocumentsMutation = graphql(`
  mutation McpRetryDocuments($ids: [ID!]!) {
    retryArtifacts(ids: $ids) { ...McpRunPayload }
  }
  fragment McpRunPayload on RunPayload {
    run { ...McpRun }
    errors { field code message }
  }
`);

export const ReprocessDocumentsMutation = graphql(`
  mutation McpReprocessDocuments($ids: [ID!]!) {
    reprocessArtifacts(ids: $ids) { ...McpRunPayload }
  }
`);

export const ResendDocumentsMutation = graphql(`
  mutation McpResendDocuments($ids: [ID!]!, $channelId: ID) {
    resendArtifacts(ids: $ids, channelId: $channelId) { ...McpRunPayload }
  }
`);
