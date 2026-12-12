/**
 * Playwright fixture that collects V8 JS coverage from each test page
 * and writes a combined lcov report after all tests complete.
 *
 * Coverage is collected via Chromium's built-in page.coverage API and
 * converted to lcov format by `coverage-lcov.js` (v8-to-istanbul).
 *
 * Simultaneous suite runs share the raw-dump directory: every dump carries
 * the run id `global-setup.js` mints, and the report step merges and sweeps
 * only this run's dumps (aging out stale leftovers from runs that died
 * before their own sweep). The naming contract — id mint and validation,
 * dump naming, the prefix-anchored ownership predicate, age-out, and the
 * unreadable-dump skip — is the shared module
 * `packages/shared/tests/support/coverage-run.js`, consumed by the
 * extension e2e harness too.
 */

import { test as base } from '@playwright/test';
import { isolationFixtures } from '../../../shared/tests/support/playwright-isolation.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { lcovRecord } from './coverage-lcov.js';
import {
  writeRawDump,
  ownDumpMatcher,
  ageOutForeignDumps,
  readRawDump,
} from '../../../shared/tests/support/coverage-run.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Paths
const coverageDir = path.resolve(__dirname, 'coverage');
const rawDir = path.resolve(coverageDir, 'raw');
const distPath = path.resolve(__dirname, '../../dist');

// Source files we want coverage for (served from dist/, reported under src/).
// A loaded script left out must be a reasoned exclusion: see TRACKED_LISTS in
// scripts/check-test-inventory.js (COV-3).
const TRACKED_FILES = ['panel.js', 'persistence.js', 'adapter-tauri.js', 'auto-sync-host.js'];

// Ensure coverage directories exist
fs.mkdirSync(rawDir, { recursive: true });

let testCounter = 0;

/**
 * Extended test fixture that starts/stops JS coverage on each page.
 */
export const test = base.extend({
  ...isolationFixtures,
  // The runner's browser lives as long as the worker: it starts before the
  // isolation guard notes what runs, and is no test's to end.
  startedOncePerWorker: [
    async ({ browser }, use) => {
      void browser;
      await use();
    },
    { scope: 'worker' },
  ],

  page: async ({ page }, use) => {
    // Start V8 JS coverage BEFORE navigation so we capture module initialization
    await page.coverage.startJSCoverage({ resetOnNavigation: false });

    await use(page);

    // Stop coverage and save raw V8 data. The run id scopes the file to THIS
    // run — each teardown merges and sweeps only its own run's dumps — and
    // the pid keeps names unique across this run's worker processes. The
    // directory is (re)created before every write, because a simultaneous
    // run's teardown may have just removed it.
    const coverage = await page.coverage.stopJSCoverage();
    writeRawDump(rawDir, 'coverage', testCounter++, coverage);
  },
});

export { expect } from '@playwright/test';

/**
 * Convert all collected raw V8 coverage files to a single lcov report.
 * Called from the global teardown.
 */
export async function generateLcovReport() {
  let allFiles;
  try {
    allFiles = fs.readdirSync(rawDir);
  } catch {
    return; // no dump directory — nothing was collected
  }

  // This suite's one writer family is the `coverage` prefix stamped above.
  const isOwn = ownDumpMatcher(['coverage']);
  ageOutForeignDumps(rawDir, allFiles, isOwn);

  // This run's own dumps: the only files merged below, and the only files
  // swept at the end — one filtered list drives both.
  const rawFiles = allFiles.filter(isOwn);
  if (rawFiles.length === 0) return;

  // Merge coverage entries by script URL
  const mergedByUrl = new Map();

  for (const file of rawFiles) {
    const entries = readRawDump(rawDir, file);
    if (entries === null) continue;
    for (const entry of entries) {
      // Only track our source files served from the local test server
      const url = entry.url;
      const filename = TRACKED_FILES.find((f) => url.endsWith(`/${f}`));
      if (!filename) continue;

      if (!mergedByUrl.has(filename)) {
        mergedByUrl.set(filename, []);
      }
      mergedByUrl.get(filename).push(entry);
    }
  }

  // Convert each file's coverage to lcov
  let lcovOutput = '';
  for (const [filename, entries] of mergedByUrl) {
    lcovOutput += await lcovRecord({ filename, entries, distPath });
  }

  // Write the final lcov report
  const lcovPath = path.join(coverageDir, 'lcov.info');
  fs.writeFileSync(lcovPath, lcovOutput);

  // Sweep this run's dumps — the same list the merge above consumed. The
  // directory is left in place when it is not empty (a simultaneous run
  // still owns files there) or already gone.
  for (const file of rawFiles) {
    fs.rmSync(path.join(rawDir, file), { force: true });
  }
  try {
    fs.rmdirSync(rawDir);
  } catch {
    // Not empty, or already gone — leave it to the run that owns the rest.
  }
}
