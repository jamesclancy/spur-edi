import { graphql } from '../gql';

// Typed documents for the Partners and Channels config screens (WP-509, section 13).

// REQ-API-007, Q-179: the cost rule counts a variable `first` as its declared default, or as 200
// without one, which would cost 21,001 with this selection. The default keeps it at 5,251.
export const ConfigPartnersQuery = graphql(`
  query ConfigPartners($filter: PartnerFilter, $first: Int = 50, $after: String) {
    partners(filter: $filter, first: $first, after: $after) {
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
      }
    }
  }
`);

// CR-024: the schema has no partner group list; groups are collected from the partners they
// contain, so a group with no members cannot be found (the screen never saves one). REQ-API-007,
// Q-193: `groups { members }` under a page of 200 costs 29,201, over the 10,000 limit, so members
// are derived from the partners themselves and the loader pages through all of them (7,801 a page).
export const ConfigPartnerGroupsQuery = graphql(`
  query ConfigPartnerGroups($after: String) {
    partners(first: 200, after: $after) {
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
          }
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
  query ConfigChannels($direction: Direction) {
    channels(direction: $direction) {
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
