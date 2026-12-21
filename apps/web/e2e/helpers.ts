import { readFileSync } from 'node:fs';
import { expect, type Page, request } from '@playwright/test';
import type { RecordedRequest } from './recorder.ts';

export const JWT = /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/;

/** Follows the redirect to mock-oauth2-server's login form and signs in as the given user. */
export async function signIn(
  page: Page,
  path = '/t/acme/',
  user = 'admin@spur.local',
): Promise<URL> {
  await page.goto(path);
  await page.waitForURL(/\/spur-local\/authorize/);
  const authorize = new URL(page.url());
  await page.locator('input[name="username"]').fill(user);
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  const want = new URL(path, 'http://x').pathname.replace(/\/$/, '');
  await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === want);
  return authorize;
}

/** What the API has received so far (see recorder.ts). */
export async function apiRequests(): Promise<RecordedRequest[]> {
  const ctx = await request.newContext();
  const res = await ctx.get(`${process.env.E2E_API_URL}/__requests`);
  expect(res.ok()).toBe(true);
  const seen = (await res.json()) as RecordedRequest[];
  await ctx.dispose();
  return seen;
}

export function manifest(): Record<string, string> {
  return JSON.parse(
    readFileSync(new URL('../src/gql/persisted-documents.json', import.meta.url), 'utf8'),
  );
}
