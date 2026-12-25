/**
 * Panel parity, extension side: the shared panel flows
 * (`packages/shared/tests/support/panel-parity-scenarios.js`) driven through
 * the side panel against the real service worker. The desktop panel runs the
 * same flows in `packages/desktop/tests/integration/panel-parity-desktop.spec.js`.
 *
 * The shared flows' captured actions are written straight into the pending
 * buffer in `chrome.storage.local`, which the panel's count follows; they skip
 * the worker's write queue and its redaction, so the last case below runs a
 * re-record's Cancel with real typing on a served page.
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  PROJECT,
  captureAndCommit,
  clickOn,
  createProject,
  createRecording,
  definePanelParityScenarios,
} from '../../../../shared/tests/support/panel-parity-scenarios.js';
import {
  test as realInput,
  getPendingActions,
  setTestContent,
  waitForActionsToSettle,
} from '../helpers/extension-fixture.js';
import { waitForPanelStart, waitForWorkerStart } from '../helpers/extension-started.js';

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
    await waitForWorkerStart(sw);
    await use(sw);
  },

  panel: async ({ context, serviceWorker }, use) => {
    const extensionId = serviceWorker.url().match(/chrome-extension:\/\/([^/]+)/)[1];
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await waitForPanelStart(page);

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
// breadcrumb discards what it captured"); here the captured actions are read
// where the worker keeps them, since no recording is open to show it.
for (const crumb of ['#bc-project', '#bc-projects']) {
  test(`leaving a re-record through ${crumb} discards what it captured`, async ({
    panel,
    serviceWorker,
  }) => {
    const { page } = panel;
    await createProject(page, PROJECT);
    await createRecording(page, 'L');
    await captureAndCommit(panel, '#l1', 'l1', expect);

    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await panel.capture(clickOn('#during'));
    await expect(page.locator('#pending-action-count')).toHaveText('1');
    await page.click(crumb);
    await page.waitForSelector('#view-recording.hidden', { state: 'attached' });

    const held = () =>
      serviceWorker.evaluate(async () => {
        const { pendingActions, waitingActions } = await chrome.storage.local.get([
          'pendingActions',
          'waitingActions',
        ]);
        return [...pendingActions, ...Object.values(waitingActions ?? {}).flat()].length;
      });
    await expect.poll(held).toBe(0);
  });
}

// The same discard with real input: typing still in its field when Cancel ends
// the re-record's capture is written into the pending list by the stop, and
// Cancel's clear, sent after that stop, discards it with the re-record.
realInput(
  'typing still in its field at Cancel is discarded with the re-record',
  async ({ context, serviceWorker, testPage }) => {
    await setTestContent(testPage, '<input id="field"><button id="go">Go</button>');
    const extensionId = new URL(serviceWorker.url()).host;
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await waitForPanelStart(page);
    await createProject(page, PROJECT);
    await createRecording(page, 'T');

    await testPage.bringToFront();
    await testPage.click('#go');
    await expect(page.locator('#pending-action-count')).not.toHaveText('0');
    await page.fill('#narration-input', 't1');
    await page.click('#btn-commit-step');
    await expect(page.locator('.step-item')).toHaveCount(1);

    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Paused');
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await testPage.bringToFront();
    await testPage.focus('#field');
    await testPage.keyboard.type('held');
    await page.click('#btn-rerecord-cancel');
    await expect(page.locator('#rerecord-banner')).toBeHidden();

    await waitForActionsToSettle(serviceWorker, testPage);
    expect(await getPendingActions(serviceWorker)).toEqual([]);
    await expect(page.locator('#pending-action-count')).toHaveText('0');
    await page.close();
  },
);

// Regression: #980 — with capture left running by Cancel, typing still in its
// field was not ended before Cancel's clear, so it was written when the field
// lost focus and landed in the next step.
// https://github.com/Arsarneq/docent/issues/980
realInput(
  'regression_980_typing_still_in_its_field_at_cancel_does_not_land_in_the_next_step',
  async ({ context, serviceWorker, testPage }) => {
    await setTestContent(testPage, '<input id="field"><button id="go">Go</button>');
    const extensionId = new URL(serviceWorker.url()).host;
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await waitForPanelStart(page);
    await createProject(page, PROJECT);
    await createRecording(page, 'T');

    await testPage.bringToFront();
    await testPage.click('#go');
    await expect(page.locator('#pending-action-count')).not.toHaveText('0');
    await page.fill('#narration-input', 't1');
    await page.click('#btn-commit-step');
    await expect(page.locator('.step-item')).toHaveCount(1);

    // Capture is running when the re-record starts, so Cancel leaves it running.
    await expect(page.locator('#recording-badge')).toHaveText('Recording');
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await testPage.bringToFront();
    await testPage.focus('#field');
    await testPage.keyboard.type('held');
    await page.click('#btn-rerecord-cancel');
    await expect(page.locator('#rerecord-banner')).toBeHidden();
    await expect(page.locator('#recording-badge')).toHaveText('Recording');

    await testPage.bringToFront();
    await testPage.click('#go');
    await waitForActionsToSettle(serviceWorker, testPage);
    const pending = await getPendingActions(serviceWorker);
    expect(pending.map((a) => [a.type, a.value ?? a.element?.selector])).toEqual([
      ['click', '#go'],
    ]);
    await page.close();
  },
);
