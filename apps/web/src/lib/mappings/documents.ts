import { graphql } from '../../gql';

/** Mappings screen list (section 13 `mappings`). */
export const MappingListQuery = graphql(`
  query MappingList($search: String, $includeArchived: Boolean = false) {
    mappings(search: $search, includeArchived: $includeArchived) {
      id
      code
      name
      archivedAt
      fromEditype
      fromMessageType
      toEditype
      toMessageType
      currentVersion {
        id
        version
      }
      draft {
        id
        version
      }
    }
  }
`);

/** One mapping for the studio: its draft, its published version and its test cases. */
export const MappingStudioQuery = graphql(`
  query MappingStudio($id: ID!) {
    mapping(id: $id) {
      id
      archivedAt
      code
      name
      fromEditype
      fromMessageType
      toEditype
      toMessageType
      currentVersion {
        id
        version
        status
        source
      }
      draft {
        id
        version
        status
        source
      }
      versions {
        id
        version
        status
        source
        notes
        createdAt
        createdBy {
          id
          name
          email
        }
      }
      testCases {
        id
        name
        ctxFixture
      }
    }
  }
`);

/**
 * Presigned GETs for the test cases' files (CR-027): valid for 5 minutes and audited on every
 * resolution (REQ-API-005), so the studio asks for them only when a case is selected.
 */
export const MappingTestFilesQuery = graphql(`
  query MappingTestFiles($id: ID!) {
    mapping(id: $id) {
      id
      testCases {
        id
        inputDownloadUrl
        expectedDownloadUrl
      }
    }
  }
`);

export const UpsertMappingTestCaseMutation = graphql(`
  mutation UpsertMappingTestCase($input: MappingTestCaseInput!) {
    upsertMappingTestCase(input: $input) {
      testCase {
        id
        name
        ctxFixture
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

/**
 * Candidate grammars for the mapping's from and to message types, with their `extends` chains
 * (three layers deep, as the grammar editor reads them), for the generated types (REQ-GRM-013).
 */
export const MappingGrammarsQuery = graphql(`
  query MappingGrammars(
    $fromEditype: Editype!
    $fromType: String!
    $toEditype: Editype!
    $toType: String!
  ) {
    from: grammars(editype: $fromEditype, search: $fromType) {
      id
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
        status
        shared
        title
        body
        extends {
          id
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
            status
            shared
            title
            body
          }
        }
      }
    }
    to: grammars(editype: $toEditype, search: $toType) {
      id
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
        status
        shared
        title
        body
        extends {
          id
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
            status
            shared
            title
            body
          }
        }
      }
    }
  }
`);

export const SaveMappingDraftMutation = graphql(`
  mutation SaveMappingDraft($input: MappingDraftInput!) {
    saveMappingDraft(input: $input) {
      mapping {
        id
        draft {
          id
          version
          status
          source
        }
        versions {
          id
          version
          status
          source
          notes
          createdAt
          createdBy {
            id
            name
            email
          }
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

/** Runs every test case (REQ-SCR-011); the studio runs it on save against the draft. */
export const TestMappingMutation = graphql(`
  mutation TestMapping($mappingId: ID!, $draft: Boolean!) {
    testMapping(mappingId: $mappingId, draft: $draft) {
      passed
      failed
      cases {
        testCase {
          id
          name
        }
        passed
        diff
        output
        error {
          code
          message
          file
          line
          column
        }
      }
      warnings {
        code
        severity
        message
        path
        fieldAddr
      }
    }
  }
`);

export const PublishMappingMutation = graphql(`
  mutation PublishMapping($mappingId: ID!, $notes: String, $overrideReason: String) {
    publishMapping(mappingId: $mappingId, notes: $notes, overrideReason: $overrideReason) {
      mapping {
        id
        currentVersion {
          id
          version
          status
          source
        }
        draft {
          id
          version
          status
          source
        }
        versions {
          id
          version
          status
          source
          notes
          createdAt
          createdBy {
            id
            name
            email
          }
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
