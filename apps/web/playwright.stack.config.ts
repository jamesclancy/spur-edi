import { defineConfig, devices } from '@playwright/test';

// The section 17 end-to-end journeys against `pnpm dev` on the local stack (WP-512, Gate G5).
// Started by e2e/stack-run.ts (`pnpm test:e2e:stack`), which supplies the URLs below.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

export default defineConfig({
  testDir: './e2e/journeys',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  // The worker polls folders and `next dev` compiles each route on first visit.
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: 'retain-on-failure',
    navigationTimeout: 60_000,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(executablePath ? { launchOptions: { executablePath } } : {}),
      },
    },
  ],
});
