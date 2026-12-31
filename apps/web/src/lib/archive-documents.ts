import { graphql } from '../gql';

// Typed documents for archive and restore in the config screens (WP-823, CR-087, REQ-API-012).

/** Where-used before archiving: active and archived referrers of one item. */
export const ConfigUsagesQuery = graphql(`
  query ConfigUsages($kind: ConfigKind!, $id: ID!) {
    usages(kind: $kind, id: $id) {
      kind
      id
      code
      name
      archived
    }
  }
`);

export const ArchiveConfigItemMutation = graphql(`
  mutation ArchiveConfigItem($kind: ConfigKind!, $id: ID!) {
    archiveConfigItem(kind: $kind, id: $id) {
      kind
      id
      archivedAt
      errors {
        field
        code
        message
      }
      usages {
        kind
        id
        code
        name
        archived
      }
    }
  }
`);

export const RestoreConfigItemMutation = graphql(`
  mutation RestoreConfigItem($kind: ConfigKind!, $id: ID!) {
    restoreConfigItem(kind: $kind, id: $id) {
      kind
      id
      archivedAt
      errors {
        field
        code
        message
      }
    }
  }
`);
