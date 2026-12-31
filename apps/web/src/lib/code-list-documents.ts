import { graphql } from '../gql';

// Typed documents for the Code lists config screen (WP-523, section 13).

export const ConfigCodeListsQuery = graphql(`
  query ConfigCodeLists($includeArchived: Boolean = false) {
    codeLists(includeArchived: $includeArchived) {
      id
      code
      name
      columns
      updatedAt
      archivedAt
    }
  }
`);

export const ConfigCodeListQuery = graphql(`
  query ConfigCodeList($id: ID!, $search: String, $first: Int, $after: String) {
    codeList(id: $id) {
      id
      code
      name
      columns
      updatedAt
      archivedAt
      entries(search: $search, first: $first, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        edges {
          node {
            key
            values
          }
        }
      }
    }
  }
`);

export const UpsertCodeListMutation = graphql(`
  mutation UpsertCodeList($input: CodeListInput!) {
    upsertCodeList(input: $input) {
      codeList {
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

export const ImportCodeListCsvMutation = graphql(`
  mutation ImportCodeListCsv($codeListId: ID!, $uploadKey: String!, $mode: ImportMode!) {
    importCodeListCsv(codeListId: $codeListId, uploadKey: $uploadKey, mode: $mode) {
      codeList {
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
