import { defineConfig } from 'vitest/config';

// Q-690: the opt-in real-account run (`test:aws`, via test/aws/run.ts). Real services are slower
// than the containers, and the SQS suite waits in real time.
export default defineConfig({
  test: {
    include: ['test/aws/**/*.aws.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
