/**
 * Panel parity, extension side: the shared panel flows
 * (`packages/shared/tests/support/panel-parity-scenarios.js`) driven through
 * the side panel against the real service worker. The desktop panel runs the
 * same flows in `packages/desktop/tests/integration/panel-parity-desktop.spec.js`.
 *
 * A captured action arrives as the recorder's would: appended to the pending
 * buffer in `chrome.storage.local`, which the panel's count follows.
 */

import { test as base, expect, chromium } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';
import { definePanelParityScenarios } from '../../../../shared/tests/support/panel-parity-scenarios.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');

const test = base.extend({
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      headless: false,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-first-run',
        '--disable-default-apps',
      ],
    });
    await use(context);
    await context.close();
  },

  serviceWorker: async ({ context }, use) => {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await use(sw);
  },

  panel: async ({ context, serviceWorker }, use) => {
    const extensionId = serviceWorker.url().match(/chrome-extension:\/\/([^/]+)/)[1];
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 10000 });

    const capture = (action) =>
      serviceWorker.evaluate(async (a) => {
        const { pendingActions = [] } = await chrome.storage.local.get('pendingActions');
        const next = [...pendingActions, a];
        await chrome.storage.local.set({ pendingActions: next, pendingCount: next.length });
      }, action);

    const savedRecording = (projectName, recordingName) =>
      serviceWorker.evaluate(
        async ({ p, r }) => {
          const { projects } = await chrome.storage.local.get('projects');
          const project = projects.find((x) => x.name === p);
          return project.recordings.find((x) => x.name === r);
        },
        { p: projectName, r: recordingName },
      );

    await use({ page, capture, savedRecording });
    await page.close();
  },
});

definePanelParityScenarios({ test, expect });

// Leaving a re-record through a breadcrumb discards what it captured, as Cancel
// does. The desktop pins the same in its suite ("leaving a re-record through a
// breadcrumb discards what it captured"); here the pending buffer is read where
// the worker keeps it, since no recording is open to show it.
for (const crumb of ['#bc-project', '#bc-projects']) {
  test(`leaving a re-record through ${crumb} discards what it captured`, async ({
    panel,
    serviceWorker,
  }) => {
    const { page, capture } = panel;
    await page.click('#btn-new-project');
    await page.fill('#new-project-name', 'Parity');
    await page.click('#btn-new-project-create');
    await page.click('#btn-new-recording');
    await page.fill('#new-recording-name', 'L');
    await page.click('#btn-new-recording-create');
    await page.waitForSelector('#view-recording:not(.hidden)');
    await capture({ type: 'click', timestamp: Date.now(), element: { selector: '#l1' } });
    await page.fill('#narration-input', 'l1');
    await page.click('#btn-commit-step');
    await expect(page.locator('.step-item')).toHaveCount(1);

    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await capture({ type: 'click', timestamp: Date.now(), element: { selector: '#during' } });
    await expect(page.locator('#pending-action-count')).toHaveText('1');
    await page.click(crumb);
    await page.waitForSelector('#view-recording.hidden', { state: 'attached' });

    const held = () =>
      serviceWorker.evaluate(
        async () => (await chrome.storage.local.get('pendingCount')).pendingCount,
      );
    await expect.poll(held).toBe(0);
  });
}
