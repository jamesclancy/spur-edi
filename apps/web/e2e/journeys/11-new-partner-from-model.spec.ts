import { expect, test } from '@playwright/test';
import { axeBlocking } from '../helpers.ts';
import { signIn } from './stack-helpers.ts';

// WP-828 AC6 on the local stack: an Admin runs "New partner from a model" from the seeded
// partner RETAILCO against the real API, and axe finds no serious issue (REQ-WEB-012,
// REQ-WEB-007); Viewers and Operators get no entry and no flow (REQ-WEB-004). The stack seed has
// no route, channel or rule that names RETAILCO, so the flow is the partner and its identifiers;
// the full copy from the demo partner GLOBEX runs against the mock API (e2e/new-from-model.spec.ts,
// SPEC-Q-1120). Codes are new in every run. Tagged e2e-stack and new-partner-journey.

const RUN = Date.now().toString(36).toUpperCase();
const PAGE_TIMEOUT = 60_000;

test.describe.configure({ timeout: 240_000 });

test('section 17 @e2e-stack @new-partner-journey: a partner from RETAILCO; axe finds no serious issue', async ({
  page,
}) => {
  page.setDefaultTimeout(PAGE_TIMEOUT);
  const code = `NEW-${RUN}`;
  await signIn(page, '/t/acme/config/partners');
  await page.getByRole('link', { name: 'New partner from a model' }).click();
  await page.getByRole('link', { name: 'Use RETAILCO as the model' }).click();
  await expect(page.getByRole('heading', { name: 'Review the new partner' })).toBeVisible();
  await axeBlocking(page, 'new partner review', 'main');

  const partner = page.getByRole('group', { name: 'Partner', exact: true });
  await partner.getByLabel('Code', { exact: true }).fill(code);
  await partner.getByLabel('Name', { exact: true }).fill(`New partner ${RUN}`);
  await partner.getByLabel('Identifier value (edifact 14)').fill(`49${RUN}`.slice(0, 13));
  await page.getByRole('button', { name: 'Create the partner and its items' }).click();

  const steps = page.getByRole('list', { name: 'Steps' });
  await expect(steps.locator('li[data-step="identifiers"]')).toHaveAttribute('data-state', 'done');
  await expect(page.getByRole('heading', { name: 'Which rule fires' })).toBeVisible();
  await axeBlocking(page, 'new partner finished', 'main');
  await page.getByRole('button', { name: 'Finish and open the partner' }).click();
  await expect(page.getByRole('heading', { name: `Partner ${code}` })).toBeVisible();
});

for (const user of ['viewer@spur.local', 'operator@spur.local'] as const) {
  test(`section 17 @e2e-stack @new-partner-journey: no flow for ${user}`, async ({ page }) => {
    page.setDefaultTimeout(PAGE_TIMEOUT);
    await signIn(page, '/t/acme/config/partners', user);
    await expect(page.getByRole('heading', { name: 'Partners' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'New partner from a model' })).toHaveCount(0);
    await page.goto('/t/acme/config/partners/new-from');
    await expect(page.getByRole('heading', { name: 'Not authorized' })).toBeVisible();
  });
}
