import { graphql } from '../gql';

/** One page of runs for the Runs screen (REQ-WEB-005). */
export const RunListQuery = graphql(`
  query RunList($filter: RunFilter, $first: Int, $after: String) {
    runs(filter: $filter, first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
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

/** One run, polled after "Run route now" until it ends (REQ-API-009). */
export const RunQuery = graphql(`
  query RunStatus($id: ID!) {
    run(id: $id) {
      id
      trigger
      status
      endedAt
      counts {
        pending
        ok
        error
      }
    }
  }
`);

export const RunRouteRoutesQuery = graphql(`
  query RunRouteRoutes {
    routes {
      id
      code
      name
    }
  }
`);

export const RunRouteMutation = graphql(`
  mutation RunRoute($routeId: ID!) {
    runRoute(routeId: $routeId) {
      run {
        id
        trigger
        status
        counts {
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

/** Channels an outbound file can be resent to. */
export const OutboundChannelsQuery = graphql(`
  query OutboundChannels {
    channels(direction: OUT) {
      id
      code
      name
      direction
    }
  }
`);

export const ResendArtifactsMutation = graphql(`
  mutation ResendArtifacts($ids: [ID!]!, $channelId: ID, $scoped: Boolean!) {
    resendArtifacts(ids: $ids, channelId: $channelId) {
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

/** A document's tree (operators only) and its translated output (section 14 Documents). */
export const DocumentDetailQuery = graphql(`
  query DocumentDetail($id: ID!, $withTree: Boolean!) {
    artifact(id: $id) {
      id
      editype
      businessRef
      messageType
      tree @include(if: $withTree)
      children {
        id
        kind
        direction
        stage
        status
        messageType
        businessRef
        filename
        createdAt
      }
    }
  }
`);
