import type { CodegenConfig } from '@graphql-codegen/cli';

// GraphQL Codegen client preset over the committed API schema (REQ-WEB-001). Persisted documents
// (REQ-API-006): every document carries its SHA-256 hash, and src/gql/persisted-documents.json is
// the manifest the API loads in production. Output is generated, git-ignored, and rebuilt before
// typecheck, test and build.
const config: CodegenConfig = {
  schema: '../api/schema.graphql',
  documents: ['src/**/*.{ts,tsx}', '!src/gql/**'],
  ignoreNoDocuments: false,
  generates: {
    './src/gql/': {
      preset: 'client',
      config: {
        documentMode: 'string',
        enumsAsTypes: true,
        useTypeImports: true,
        // DateTime is an ISO 8601 string on the wire; JSON stays unknown until validated.
        scalars: { DateTime: 'string', JSON: 'unknown' },
      },
      presetConfig: {
        fragmentMasking: false,
        persistedDocuments: { hashAlgorithm: 'sha256', mode: 'embedHashInDocument' },
      },
    },
  },
};

export default config;
