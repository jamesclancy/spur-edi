import type { CodegenConfig } from '@graphql-codegen/cli';

// GraphQL Codegen client preset over the committed API schema, as the CLI uses it (WP-607).
// Persisted documents (REQ-API-006, REQ-MCP-004): every operation the MCP server sends carries its
// SHA-256 hash, and src/gql/persisted-documents.json is the manifest. The output is generated and
// git-ignored; `pnpm --filter @spur/mcp manifest:update` copies the manifest to the committed
// persisted-documents.json that the API loads from SPUR_MCP_PERSISTED_DOCUMENTS (WP-816).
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
        // Node runs the server's TypeScript as it is, so relative imports name the .ts file.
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
