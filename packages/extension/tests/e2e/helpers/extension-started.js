/**
 * Waits for the extension's start.
 *
 * On a fresh browser the extension may still be starting when a test gets its
 * worker or opens the panel. Each wait here ends on a state the start leaves.
 * docs/test/e2e.md, Extension start, says when a spec awaits which.
 */

import { STORAGE_QUOTA_KEY } from '../../../lib/storage-quota.js';
import { waitForState } from './deadline-poll.js';

/**
 * Wait until what the worker's start writes on a fresh browser is in storage.
 * The install handler seeds its keys in one write, which `projects` stands for
 * here; the storage pressure state is written on its own, before or after.
 *
 * Call it before storage is cleared: the worker publishes an unchanged storage
 * pressure state only once, so after a clear this times out.
 *
 * @param {import('@playwright/test').Worker} serviceWorker
 * @returns {Promise<void>}
 */
export async function waitForWorkerStart(serviceWorker) {
  const startKeys = ['projects', STORAGE_QUOTA_KEY];
  await waitForState(
    () =>
      serviceWorker.evaluate(
        async (keys) => Object.keys(await chrome.storage.local.get(keys)),
        startKeys,
      ),
    (stored) => startKeys.every((key) => stored.includes(key)),
    `the worker's start to have stored ${startKeys.join(' and ')}`,
  );
}

/**
 * Wait until the panel page has drawn a project list, an empty one or not; the
 * static page shows neither a list nor the line that says there is none.
 *
 * Where the first list cannot be loaded nothing is drawn, and this times out.
 * A sync cycle that ends while the panel loads draws a list too, and this can
 * return on that one, before the start's own.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
export async function waitForPanelStart(page) {
  // The bound the shared poll gives a state by default (deadline-poll.js).
  await page.waitForSelector('#projects-empty:not(.hidden), #project-list > li', {
    timeout: 10_000,
  });
}
