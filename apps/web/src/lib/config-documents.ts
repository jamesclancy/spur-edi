import { graphql } from '../gql';

// Typed documents for the Partners and Channels config screens (WP-509, section 13).

export const ConfigPartnersQuery = graphql(`
  query ConfigPartners($filter: PartnerFilter, $first: Int, $after: String) {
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
// contain, so a group with no members cannot be found (the screen never saves one).
export const ConfigPartnerGroupsQuery = graphql(`
  query ConfigPartnerGroups {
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
            members {
              id
            }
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
