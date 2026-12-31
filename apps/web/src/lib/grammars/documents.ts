import { graphql } from '../../gql';

/** Shared packs and tenant grammars, filtered by editype and search (section 13 `grammars`). */
export const GrammarListQuery = graphql(`
  query GrammarList($editype: Editype, $search: String, $includeArchived: Boolean = false) {
    grammars(editype: $editype, search: $search, includeArchived: $includeArchived) {
      id
      editype
      messageType
      version
      status
      shared
      title
      archivedAt
      extends {
        id
        messageType
        version
      }
    }
  }
`);

/**
 * One grammar with its `extends` chain, four layers deep, for the editor and tree preview. Real
 * chains have two or three layers (packages/grammar MAX_OVERLAY_DEPTH notes).
 */
export const GrammarEditorQuery = graphql(`
  query GrammarEditor($id: ID!) {
    grammar(id: $id) {
      id
      editype
      messageType
      version
      status
      shared
      title
      archivedAt
      body
      extends {
        id
        messageType
        version
        shared
        title
        body
        extends {
          id
          messageType
          version
          shared
          title
          body
          extends {
            id
            messageType
            version
            shared
            title
            body
          }
        }
      }
    }
  }
`);

export const SaveGrammarDraftMutation = graphql(`
  mutation SaveGrammarDraft($input: GrammarInput!) {
    saveGrammarDraft(input: $input) {
      grammar {
        id
        version
        status
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const CreateSampleUploadMutation = graphql(`
  mutation CreateSampleUpload($filename: String!) {
    createUpload(purpose: SAMPLE, filename: $filename) {
      uploadKey
      url
      headers
    }
  }
`);

export const ParseSampleMutation = graphql(`
  mutation ParseSample($grammarId: ID!, $uploadKey: String!) {
    parseSample(grammarId: $grammarId, uploadKey: $uploadKey) {
      ok
      documents
      tree
      issues {
        code
        severity
        message
        recordId
        path
        fieldAddr
        line
        byteOffset
      }
    }
  }
`);

/** Publishes the saved draft (section 13 `publishGrammar`); the editor then opens it read-only. */
export const PublishGrammarMutation = graphql(`
  mutation PublishGrammar($id: ID!) {
    publishGrammar(id: $id) {
      grammar {
        id
        version
        status
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

/** Code lists by code, for the reference page's code meanings (section 9). */
export const ReferenceCodeListsQuery = graphql(`
  query ReferenceCodeLists {
    codeLists {
      id
      code
    }
  }
`);

export const ReferenceCodeListEntriesQuery = graphql(`
  query ReferenceCodeListEntries($id: ID!, $after: String) {
    codeList(id: $id) {
      code
      entries(first: 200, after: $after) {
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
