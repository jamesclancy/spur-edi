import { graphql } from '../gql';

// Typed documents for the webhooks screen (CR-092, REQ-API-016). A subscription's URL is only
// ever sent, in `SetWebhookUrl`, and no document reads one back; the signing secret appears only
// in the answer to `RotateWebhookSecret` (REQ-SEC-003, REQ-SEC-005).

export const WebhooksPageQuery = graphql(`
  query WebhooksPage {
    webhookSubscriptions {
      id
      name
      events
      partnerIds
      messageTypes
      includeTest
      active
      urlSet
      rotationEndsAt
    }
    partners(first: 200) {
      edges {
        node {
          id
          code
          name
        }
      }
    }
    grammars {
      id
      messageType
    }
  }
`);

export const WebhookDeliveriesQuery = graphql(`
  query WebhookDeliveries($subscriptionId: ID!, $first: Int, $after: String) {
    webhookDeliveries(subscriptionId: $subscriptionId, first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          at
          attempt
          events
          status
          outcome
          error
        }
      }
    }
  }
`);

export const UpsertWebhookSubscriptionMutation = graphql(`
  mutation UpsertWebhookSubscription($input: WebhookSubscriptionInput!) {
    upsertWebhookSubscription(input: $input) {
      subscription {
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

export const SetWebhookUrlMutation = graphql(`
  mutation SetWebhookUrl($id: ID!, $url: String!) {
    setWebhookUrl(id: $id, url: $url) {
      subscription {
        id
        urlSet
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const RotateWebhookSecretMutation = graphql(`
  mutation RotateWebhookSecret($id: ID!) {
    rotateWebhookSecret(id: $id) {
      subscription {
        id
        rotationEndsAt
      }
      secret
      errors {
        field
        code
        message
      }
    }
  }
`);

export const DeleteWebhookSubscriptionMutation = graphql(`
  mutation DeleteWebhookSubscription($id: ID!) {
    deleteWebhookSubscription(id: $id) {
      deletedId
      errors {
        field
        code
        message
      }
    }
  }
`);

export const SendTestWebhookMutation = graphql(`
  mutation SendTestWebhook($id: ID!) {
    sendTestWebhook(id: $id) {
      subscription {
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
