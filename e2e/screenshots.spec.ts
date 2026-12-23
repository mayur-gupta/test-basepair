// Regenerates the pictures in docs/ that the README shows. Not part of the
// normal run: SCREENSHOTS=1 npx playwright test screenshots

import { expect, test } from '@playwright/test';

test.skip(!process.env.SCREENSHOTS, 'only when asked for');
test.use({ viewport: { width: 1440, height: 860 }, colorScheme: 'light' });

test('README screenshots', async ({ page }) => {
  // Every example has finished its first run: one succeeded or failed by chance, one always fails.
  await page.goto('/');
  for (const example of ['Nightly ETL', 'Release', 'Broken import']) {
    await expect(page.locator('.pipe').filter({ hasText: example })).toContainText(/Succeeded|Failed/, { timeout: 40_000 });
  }

  // A run in progress: tasks that can run side by side do.
  await page.getByRole('button', { name: 'Run Nightly ETL (example)' }).click();
  await page.locator('.pipe').filter({ hasText: 'Nightly ETL' }).getByRole('link', { name: /Run #2/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Running');
  await page.waitForTimeout(2200);
  await page.screenshot({ path: 'docs/run-in-progress.png' });

  // The list while that run is going.
  await page.getByRole('link', { name: 'Pipelines', exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Pipelines' })).toBeVisible();
  await page.screenshot({ path: 'docs/pipelines.png' });

  // A failed run: what went wrong, and what was skipped because of it.
  await page.locator('.pipe').filter({ hasText: 'Broken import' }).getByRole('link', { name: /Run #1: Failed/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Failed');
  // Tall enough for the whole page, so the picture needs no scrolling.
  await page.setViewportSize({ width: 1440, height: 1340 });
  await page.screenshot({ path: 'docs/failed-run.png' });
});
