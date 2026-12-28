import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// Dev only (WP-710): `pnpm --filter @spur/visual-mapping-spike dev` serves the page on localhost.
// There is no build; nothing here is deployed. The page reads the sample mappings from
// packages/test-fixtures, so the repository root is allowed.
export default defineConfig({
  root: fileURLToPath(new URL('./src/ui', import.meta.url)),
  esbuild: { jsx: 'automatic' },
  server: {
    host: '127.0.0.1',
    fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] },
  },
});
