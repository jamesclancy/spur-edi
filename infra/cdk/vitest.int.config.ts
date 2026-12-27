import { defineConfig } from 'vitest/config';

// WP-709b: builds the `large` task image from its bundle with a local container engine (Docker or
// Podman through DOCKER_HOST) and runs it once. Needs the workspace packages built (turbo ^build).
export default defineConfig({
  test: {
    include: ['test/int/**/*.int.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
