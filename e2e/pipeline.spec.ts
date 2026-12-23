// The brief's user stories, end to end in a real browser: define a pipeline,
// trigger it from the UI, and watch it finish without refreshing the page.

import { expect, test } from '@playwright/test';

test('define a pipeline, run it from the UI, and watch it finish without a refresh', async ({ page }) => {
  const name = `Browser test ${Date.now()}`;

  // Define: a name and two tasks, the second depending on the first.
  await page.goto('/new');
  await page.getByLabel('Pipeline name').fill(name);
  await page.getByLabel('Task id').first().fill('fetch');
  await page.getByLabel('Takes (seconds)').first().fill('1');
  await page.getByRole('button', { name: '+ Add task' }).click();
  await page.getByLabel('Task id').nth(1).fill('report');
  await page.getByLabel('Takes (seconds)').nth(1).fill('1');
  await page.getByRole('group', { name: 'Tasks that report runs after' }).getByRole('button', { name: 'fetch' }).click();
  await page.getByRole('button', { name: 'Create pipeline' }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();

  // Anything set on the page is lost by a reload, so this mark proves there was none.
  await page.evaluate(() => ((window as any).stillTheSamePage = true));

  // Trigger from the UI.
  await page.getByRole('button', { name: 'Run pipeline' }).click();
  await expect(page).toHaveURL(/\/runs\//);
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toContainText('Run #1');

  // Dependencies are respected: while "fetch" runs, "report" has not started.
  const row = (taskId: string) => page.locator('tbody tr').filter({ has: page.getByText(taskId, { exact: true }) });
  await expect(row('fetch')).toContainText('Running');
  await expect(row('report')).toContainText('Pending');

  // The page keeps itself current until the run is done.
  await expect(heading).toContainText('Succeeded', { timeout: 20_000 });
  await expect(row('fetch')).toContainText('Succeeded');
  await expect(row('report')).toContainText('Succeeded');
  expect(await page.evaluate(() => (window as any).stillTheSamePage)).toBe(true);

  // The list shows the pipeline with its latest status.
  await page.getByRole('link', { name: 'Pipelines', exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Pipelines' })).toBeVisible();
  await expect(page.locator('.pipe').filter({ hasText: name })).toContainText('Succeeded');
  expect(await page.evaluate(() => (window as any).stillTheSamePage)).toBe(true);
});

test('a failed task is reported, its downstream tasks are skipped, and the other branch still finishes', async ({ page }) => {
  // The example that always fails runs once when the server first starts.
  await page.goto('/');
  const example = page.locator('.pipe').filter({ hasText: 'Broken import' });
  await expect(example).toContainText('Failed', { timeout: 30_000 });
  await example.getByRole('link', { name: /Run #1: Failed/ }).click();

  await expect(page.getByRole('heading', { level: 1 })).toContainText('Failed');
  const row = (taskId: string) => page.locator('tbody tr').filter({ has: page.getByText(taskId, { exact: true }) });
  await expect(row('parse')).toContainText('Failed');
  await expect(row('parse')).toContainText('Simulated failure');
  await expect(row('store')).toContainText('Skipped');
  await expect(row('store')).toContainText('upstream task "parse" failed');
  await expect(row('archive_raw')).toContainText('Succeeded');
  await expect(page.getByRole('region', { name: 'What went wrong' })).toBeVisible();
});
