import { defineConfig } from '@playwright/test';

// The runs `specs/isolation-guard.spec.js` starts: each file here is one
// test that leaves something behind, or cleans up after itself.
export default defineConfig({
  testDir: '.',
  testMatch: '*.fixture.js',
  retries: 0,
  workers: 1,
  reporter: 'line',
});
