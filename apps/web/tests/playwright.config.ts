import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const baseURL = 'http://127.0.0.1:4175';

export default defineConfig({
  testDir: '.',
  outputDir: '../../../dist/web-browser-results',
  use: {
    baseURL,
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE },
  },
  webServer: {
    command: 'npm run dev -- --port 4175 --strictPort',
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    url: baseURL,
  },
});
