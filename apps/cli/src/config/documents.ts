import { graphql } from '../gql/gql.ts';

// The operations `spur config` sends (WP-607). Each is a persisted document: production sends its
// hash only, and persisted-documents.json lists it (REQ-API-006).

export const PartnersByCodeQuery = graphql(`
  query CliPartnersByCode($search: String!) {
    partners(filter: { search: $search }, first: 100) {
      edges {
        node {
          id
          code
        }
      }
    }
  }
`);

export const ExportConfigMutation = graphql(`
  mutation CliExportConfig($scope: ConfigScopeInput!) {
    exportConfig(scope: $scope) {
      bundle {
        id
        version
        downloadUrl
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const CreateUploadMutation = graphql(`
  mutation CliCreateUpload($filename: String!) {
    createUpload(purpose: CONFIG_BUNDLE, filename: $filename) {
      uploadKey
      url
      headers
    }
  }
`);

export const PreviewConfigImportMutation = graphql(`
  mutation CliPreviewConfigImport($uploadKey: String!) {
    previewConfigImport(uploadKey: $uploadKey) {
      diffHash
      changes {
        entityType
        code
        action
        before
        after
      }
    }
  }
`);

export const ApplyConfigImportMutation = graphql(`
  mutation CliApplyConfigImport($uploadKey: String!, $expectedDiffHash: String!) {
    applyConfigImport(uploadKey: $uploadKey, expectedDiffHash: $expectedDiffHash) {
      run {
        id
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

export const RunStatusQuery = graphql(`
  query CliRunStatus($id: ID!) {
    run(id: $id) {
      id
      status
    }
  }
`);
