// Browser tests. They start their own server on its own port with a fresh,
// throwaway data folder, so they never touch ./data or a server already running.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

const port = Number(process.env.E2E_PORT ?? 3199);

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${port}`,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npx vite build && npx tsx server/index.ts',
    url: `http://localhost:${port}/api/pipelines`,
    env: { PORT: String(port), DATA_DIR: mkdtempSync(join(tmpdir(), 'pipeline-runner-e2e-')) },
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
