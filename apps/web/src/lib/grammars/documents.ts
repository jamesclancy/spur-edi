import { graphql } from '../../gql';

/** Shared packs and tenant grammars, filtered by editype and search (section 13 `grammars`). */
export const GrammarListQuery = graphql(`
  query GrammarList($editype: Editype, $search: String) {
    grammars(editype: $editype, search: $search) {
      id
      editype
      messageType
      version
      status
      shared
      title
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
