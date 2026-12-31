import { graphql } from '../gql';

// Typed documents for the Partners and Channels config screens (WP-509, section 13).

// REQ-API-007, Q-179: the cost rule counts a variable `first` as its declared default, or as 200
// without one, which would cost 21,001 with this selection. The default keeps it at 5,251.
export const ConfigPartnersQuery = graphql(`
  query ConfigPartners(
    $filter: PartnerFilter
    $first: Int = 50
    $after: String
    $includeArchived: Boolean = false
  ) {
    partners(filter: $filter, first: $first, after: $after, includeArchived: $includeArchived) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          code
          name
          isSelf
          active
          archivedAt
          ackSlaMinutes
          attributes
          identifiers {
            standard
            qualifier
            value
          }
          groups {
            id
            code
            name
          }
          envelopeProfiles {
            id
            editype
            settings
            archivedAt
          }
        }
      }
    }
  }
`);

export const ConfigPartnerQuery = graphql(`
  query ConfigPartner($id: ID!) {
    partner(id: $id) {
      id
      code
      name
      isSelf
      active
      archivedAt
      ackSlaMinutes
      attributes
      identifiers {
        standard
        qualifier
        value
      }
      groups {
        id
        code
        name
      }
      envelopeProfiles(includeArchived: true) {
        id
        editype
        settings
        archivedAt
      }
    }
  }
`);

// Every partner group, members or not, 200 a page; the loader reads every page. REQ-API-007,
// Q-193: `members` is a plain list and counts as 10, so a page costs well under the 10,000 limit
// (query-cost.test.ts checks it).
export const ConfigPartnerGroupsQuery = graphql(`
  query ConfigPartnerGroups($after: String, $includeArchived: Boolean = false) {
    partnerGroups(first: 200, after: $after, includeArchived: $includeArchived) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          code
          name
          archivedAt
          members {
            id
            code
            name
          }
        }
      }
    }
  }
`);

/** The group dialog's member picker: one page of partners matching a search. */
export const ConfigMemberPickerQuery = graphql(`
  query ConfigMemberPicker($search: String, $after: String) {
    partners(filter: { search: $search }, first: 25, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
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

export const UpsertPartnerMutation = graphql(`
  mutation UpsertPartner($input: PartnerInput!) {
    upsertPartner(input: $input) {
      partner {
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

export const DeletePartnerMutation = graphql(`
  mutation DeletePartner($id: ID!) {
    deletePartner(id: $id) {
      deletedId
      errors {
        field
        code
        message
      }
    }
  }
`);

export const UpsertPartnerGroupMutation = graphql(`
  mutation UpsertPartnerGroup($input: PartnerGroupInput!) {
    upsertPartnerGroup(input: $input) {
      partnerGroup {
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

export const UpsertEnvelopeProfileMutation = graphql(`
  mutation UpsertEnvelopeProfile($input: EnvelopeProfileInput!) {
    upsertEnvelopeProfile(input: $input) {
      envelopeProfile {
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

export const ConfigChannelsQuery = graphql(`
  query ConfigChannels($direction: Direction, $includeArchived: Boolean = false) {
    channels(direction: $direction, includeArchived: $includeArchived) {
      id
      code
      name
      direction
      type
      settings
      hasSecret
      scheduleCron
      timezone
      filenameTemplate
      archive
      active
      archivedAt
      lastSuccessAt
    }
    egressAddresses
  }
`);

export const UpsertChannelMutation = graphql(`
  mutation UpsertChannel($input: ChannelInput!) {
    upsertChannel(input: $input) {
      channel {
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

export const SetChannelSecretMutation = graphql(`
  mutation SetChannelSecret($channelId: ID!, $secret: JSON!) {
    setChannelSecret(channelId: $channelId, secret: $secret) {
      channel {
        id
        hasSecret
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const TestChannelMutation = graphql(`
  mutation TestChannel($id: ID!) {
    testChannel(id: $id) {
      ok
      latencyMs
      errorCode
      message
    }
  }
`);
