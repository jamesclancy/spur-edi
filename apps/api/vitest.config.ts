import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  // graphql 16 has no "exports" map: Node loads its CommonJS build for Pothos while Vite
  // would pick the .mjs build for test files. One instance avoids "another realm" errors.
  resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
  // mock.ts is the `pnpm api:mock` entry point; mock-server.ts holds its logic and is tested.
  test: { coverage: { exclude: ['src/mock.ts'] } },
});
