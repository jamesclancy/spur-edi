import { defineConfig, devices } from '@playwright/test';
import { ciRefusal } from './e2e/landing/checks.ts';

// WP-1002: the landing page capture (e2e/landing/capture.spec.ts) against `pnpm dev` on the local
// stack. Started by `pnpm landing:shots` (e2e/landing/shots.ts) through e2e/stack-run.ts, which
// supplies the URLs below; never part of `pnpm test:e2e` or the stack journeys.
// SPEC-Q-1218 (answered): the capture runs locally only, so this config refuses to load in CI.
const refusal = ciRefusal(process.env);
if (refusal !== undefined) throw new Error(refusal);
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

export default defineConfig({
  testDir: './e2e/landing',
  testMatch: 'capture.spec.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: 40 * 60_000,
  expect: { timeout: 30_000 },
  reporter: 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: 'retain-on-failure',
    navigationTimeout: 90_000,
    viewport: { width: 1280, height: 800 },
    timezoneId: 'UTC',
    locale: 'en-US',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
        ...(executablePath ? { launchOptions: { executablePath } } : {}),
      },
    },
  ],
});
