import { defineConfig, devices } from '@playwright/test';
import { SVELTE_SPECS } from '../core/qa/flow/catalog';

delete process.env['NO_COLOR'];

const host = process.env.PLAYWRIGHT_FRONTEND_HOST || '127.0.0.1';
const port = Number(process.env.PLAYWRIGHT_FRONTEND_PORT || 4173);
const protocol = process.env.XLN_VITE_FORCE_HTTP === '1' ? 'http' : 'https';
const baseURL = `${protocol}://${host}:${port}`;

/**
 * Playwright Configuration for XLN Frontend
 *
 * Landing page tests MUST pass before deploy.
 */
export default defineConfig({
  testDir: './tests',
  testIgnore: process.env['VITE_SVELTE_WALLET'] === '1' ? [] : SVELTE_SPECS.map(spec => `**/${spec}`),
  globalSetup: '../tests/playwright-global-setup.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: 'html',
  use: {
    baseURL,
    trace: 'on-first-retry',
    ignoreHTTPSErrors: true,
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  // Run dev server before tests
  webServer: {
    command: `SKIP_TYPECHECK=1 VITE_DEV_PORT=${port} bun run dev -- --host ${host} --port ${port} --strictPort`,
    url: baseURL,
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
    timeout: 120 * 1000,
  },
});
