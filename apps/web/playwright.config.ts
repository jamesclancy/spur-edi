import { defineConfig, devices } from '@playwright/test';

// Started by e2e/run.ts (`pnpm test:e2e`), which supplies the random-port URLs below.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

export default defineConfig({
  testDir: './e2e',
  // The section 17 journeys run against `pnpm dev` (playwright.stack.config.ts), not the mock;
  // so does the landing capture (playwright.landing.config.ts, WP-1002).
  testIgnore: ['journeys/**', 'landing/**'],
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: 'retain-on-failure',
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
