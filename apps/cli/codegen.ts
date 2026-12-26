import type { CodegenConfig } from '@graphql-codegen/cli';

// GraphQL Codegen client preset over the committed API schema, as the web build uses it (WP-506).
// Persisted documents (REQ-API-006): every operation the CLI sends carries its SHA-256 hash, and
// src/gql/persisted-documents.json is the manifest. The output is generated and git-ignored;
// `pnpm --filter @spur/cli manifest:update` copies the manifest to the committed
// persisted-documents.json that the API bundle loads (WP-607).
const config: CodegenConfig = {
  schema: '../api/schema.graphql',
  documents: ['src/**/*.ts', '!src/gql/**'],
  ignoreNoDocuments: false,
  generates: {
    './src/gql/': {
      preset: 'client',
      config: {
        documentMode: 'string',
        enumsAsTypes: true,
        useTypeImports: true,
        // Node runs the CLI's TypeScript as it is, so relative imports name the .ts file.
        importExtension: '.ts',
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
