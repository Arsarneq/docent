/**
 * panel-dialogs.spec.js — the panel's own questions and messages (issue #1170).
 *
 * Chrome lets a person turn `confirm`, `alert` and `prompt` off for the panel,
 * after which a delete can no longer be confirmed and a message is never seen.
 * The panel asks in a dialog of its own, with real clicks and keys here: where
 * focus starts and returns, Escape, one question at a time, what happens when
 * the thing asked about goes away meanwhile.
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import { waitForPanelStart, waitForWorkerStart } from '../helpers/extension-started.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { writeRawDump } from '../../../../shared/tests/support/coverage-run.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');
const rawDir = path.resolve(__dirname, '../coverage/raw');

fs.mkdirSync(rawDir, { recursive: true });

let coverageCounter = 0;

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

  extensionId: async ({ context }, use) => {
    let sw;
    if (context.serviceWorkers().length > 0) {
      sw = context.serviceWorkers()[0];
    } else {
      sw = await context.waitForEvent('serviceworker');
    }
    const url = sw.url();
    const id = url.match(/chrome-extension:\/\/([^/]+)/)?.[1];
    await use(id);
  },

  serviceWorker: async ({ context }, use) => {
    let sw;
    if (context.serviceWorkers().length > 0) {
      sw = context.serviceWorkers()[0];
    } else {
      sw = await context.waitForEvent('serviceworker');
    }
    await waitForWorkerStart(sw);
    await use(sw);
  },

  panelPage: async ({ context, extensionId }, use) => {
    const page = await context.newPage();
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await waitForPanelStart(page);
    await use(page);
    // A case may close the panel itself; its coverage then goes unread.
    if (page.isClosed()) return;
    writeRawDump(rawDir, 'panel-dialogs', coverageCounter++, await page.coverage.stopJSCoverage());
    await page.close();
  },
});

const dialog = (page) => page.locator('#panel-dialog');
const stored = (serviceWorker) =>
  serviceWorker.evaluate(async () => (await chrome.storage.local.get('projects')).projects ?? []);
const names = async (serviceWorker) => (await stored(serviceWorker)).map((p) => p.name);

async function createProject(page, name) {
  await page.click('#btn-new-project');
  await page.fill('#new-project-name', name);
  await page.click('#btn-new-project-create');
  await page.waitForSelector('#view-project:not(.hidden)');
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)');
}

const deleteButton = (page, name) =>
  page.locator('#project-list li', { hasText: name }).locator('[data-action="delete"]');

async function commitOneStep(page, serviceWorker) {
  await page.locator('#project-list li', { hasText: 'Alpha' }).locator('button').first().click();
  await page.click('#btn-new-recording');
  await page.fill('#new-recording-name', 'Flow');
  await page.click('#btn-new-recording-create');
  await page.waitForSelector('#view-recording:not(.hidden)');
  await serviceWorker.evaluate(async () => {
    await chrome.storage.local.set({
      pendingActions: [
        { type: 'click', timestamp: Date.now(), element: { text: 'OK', selector: '#ok' } },
      ],
      pendingCount: 1,
    });
  });
  await page.fill('#narration-input', 'Step one');
  await page.click('#btn-commit-step');
  await expect(page.locator('#step-list li')).toHaveCount(1);
}

test.beforeEach(async ({ panelPage }) => {
  panelPage.nativeDialogs = [];
  panelPage.on('dialog', (d) => {
    panelPage.nativeDialogs.push(d.message());
    d.dismiss();
  });
  await createProject(panelPage, 'Alpha');
});

test.afterEach(async ({ panelPage }) => {
  if (!panelPage.isClosed()) expect(panelPage.nativeDialogs, 'native dialogs').toEqual([]);
});

test('regression_1170_delete_asks_in_the_panel_and_starts_on_cancel', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await deleteButton(page, 'Alpha').focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toHaveAttribute('role', 'alertdialog');
  await expect(page.getByRole('alertdialog')).toHaveAccessibleName(/Alpha/);
  await expect(page.locator('#panel-dialog-cancel')).toBeFocused();

  // Enter on the starting button keeps the project.
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeHidden();
  await expect(deleteButton(page, 'Alpha')).toBeFocused();
  expect(await names(serviceWorker)).toEqual(['Alpha']);

  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeHidden();
  await expect(deleteButton(page, 'Alpha')).toBeFocused();
  expect(await names(serviceWorker)).toEqual(['Alpha']);

  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.locator('#panel-dialog-ok')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => names(serviceWorker)).toEqual([]);
  await expect(page.locator('#btn-new-project')).toBeFocused();
});

test('regression_1170_delete_works_where_chrome_has_turned_its_dialogs_off', async ({
  panelPage: page,
  serviceWorker,
}) => {
  // What a suppressed panel answers: no question shown, and "no".
  await page.evaluate(() => {
    window.confirm = () => false;
    window.alert = () => {};
    window.prompt = () => null;
  });
  await deleteButton(page, 'Alpha').click();
  await page.click('#panel-dialog-ok');
  await expect.poll(() => names(serviceWorker)).toEqual([]);
});

test('a project is renamed through the panel dialog, with Enter', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await page.locator('#project-list li', { hasText: 'Alpha' }).locator('button').first().click();
  await page.click('#project-title');
  const field = page.locator('#panel-dialog-input');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Alpha');
  await expect(field).toHaveAccessibleName('Rename project:');
  await page.keyboard.type('Beta');
  await page.keyboard.press('Enter');
  await expect.poll(() => names(serviceWorker)).toEqual(['Beta']);
});

test('a project deleted elsewhere while its question is open is reported, not deleted twice', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await createProject(page, 'Gamma');
  await deleteButton(page, 'Alpha').click();
  await expect(dialog(page)).toBeVisible();
  const id = (await stored(serviceWorker)).find((p) => p.name === 'Alpha').project_id;
  await page.evaluate(
    (project_id) => chrome.runtime.sendMessage({ type: 'PROJECT_DELETE', project_id }),
    id,
  );
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#panel-dialog-message')).toContainText('nothing was deleted');
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#project-list li')).toHaveCount(1);
  expect(await names(serviceWorker)).toEqual(['Gamma']);
});

test('a project renamed elsewhere while its question is open is kept', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await deleteButton(page, 'Alpha').click();
  const [{ project_id }] = await stored(serviceWorker);
  await page.evaluate(
    (project_id) =>
      chrome.runtime.sendMessage({ type: 'PROJECT_RENAME', project_id, name: 'Delta' }),
    project_id,
  );
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#panel-dialog-message')).toContainText('nothing was deleted');
  await page.click('#panel-dialog-ok');
  expect(await names(serviceWorker)).toEqual(['Delta']);
});

test('a sync ending while a delete question is open leaves the question and its answer', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await deleteButton(page, 'Alpha').click();
  // Something for the cycle's end to draw, so it is seen to be handled.
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'PROJECT_CREATE', name: 'Gamma' }));
  await serviceWorker.evaluate(() => chrome.runtime.sendMessage({ type: 'SYNC_CYCLE_ENDED' }));
  await expect(page.locator('#project-list li')).toHaveCount(2);
  await expect(dialog(page)).toBeVisible();
  await expect(page.locator('#panel-dialog-cancel')).toBeFocused();
  // The row that had focus was drawn again meanwhile.
  await page.click('#panel-dialog-cancel');
  await expect(deleteButton(page, 'Alpha')).toBeFocused();
  await deleteButton(page, 'Alpha').click();
  await page.click('#panel-dialog-ok');
  await expect.poll(() => names(serviceWorker)).toEqual(['Gamma']);
});

test('a project an automatic sync removed is told without taking focus', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await page.locator('#project-list li', { hasText: 'Alpha' }).locator('button').first().click();
  const [{ project_id }] = await stored(serviceWorker);
  await page.evaluate(
    (project_id) => chrome.runtime.sendMessage({ type: 'PROJECT_DELETE', project_id }),
    project_id,
  );
  await serviceWorker.evaluate(() => chrome.runtime.sendMessage({ type: 'SYNC_CYCLE_ENDED' }));
  await expect(page.locator('#panel-notice')).toContainText('Alpha');
  await expect(dialog(page)).toBeHidden();
  await expect(page.locator('#panel-notice-dismiss')).not.toBeFocused();
  // Typing goes on where it was when the notice is dismissed.
  await page.click('#btn-settings');
  await page.fill('#settings-sync-url', 'https://sync.');
  await page.click('#panel-notice-dismiss');
  await expect(page.locator('#panel-notice')).toBeHidden();
  await page.keyboard.type('test');
  await expect(page.locator('#settings-sync-url')).toHaveValue('https://sync.test');
});

test('a panel closed with a question open deletes nothing', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await deleteButton(page, 'Alpha').click();
  await expect(dialog(page)).toBeVisible();
  await page.close();
  expect(await names(serviceWorker)).toEqual(['Alpha']);
});

test('a double-click on a delete button deletes nothing', async ({
  panelPage: page,
  serviceWorker,
}) => {
  for (const name of ['B', 'C', 'D', 'E', 'F']) await createProject(page, name);
  // A panel this short puts the dialog's Delete over a row's delete button.
  for (const height of [600, 620, 740]) {
    await page.setViewportSize({ width: height === 600 ? 320 : 360, height });
    for (const row of [4, 5]) {
      await page.locator('#project-list [data-action="delete"]').nth(row).dblclick();
      await expect(dialog(page)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog(page)).toBeHidden();
    }
  }
  expect(await names(serviceWorker)).toHaveLength(6);
});

test('a recording renamed elsewhere while its delete question is open is kept', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await commitOneStep(page, serviceWorker);
  await page.click('#bc-project');
  await page.locator('#recording-list [data-action="delete"]').click();
  const [project] = await stored(serviceWorker);
  await page.evaluate(
    (ids) =>
      chrome.runtime.sendMessage({ type: 'RECORDING_RENAME', ...ids, name: 'Renamed elsewhere' }),
    { project_id: project.project_id, recording_id: project.recordings[0].recording_id },
  );
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#panel-dialog-message')).toContainText('nothing was deleted');
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#recording-list')).toContainText('Renamed elsewhere');
});

test('a step changed elsewhere while its delete question is open leaves the recording shown and recording', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await commitOneStep(page, serviceWorker);
  await expect(page.locator('#recording-badge')).toHaveText('Recording');
  await page.locator('#step-list [data-action="delete"]').click();
  const [project] = await stored(serviceWorker);
  const [recording] = project.recordings;
  await page.evaluate(
    (message) => chrome.runtime.sendMessage({ type: 'STEP_DELETE', ...message }),
    {
      project_id: project.project_id,
      recording_id: recording.recording_id,
      logical_id: recording.steps[0].logical_id,
    },
  );
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#panel-dialog-message')).toContainText('nothing was deleted');
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#view-recording')).toBeVisible();
  await expect(page.locator('#recording-badge')).toHaveText('Recording');
  await expect(page.locator('#step-list li')).toHaveCount(0);
  await expect(page.locator('#narration-input')).toBeFocused();
});

test('deleting a step asks in the panel, and Cancel keeps it', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await commitOneStep(page, serviceWorker);
  await page.locator('#step-list [data-action="delete"]').click();
  await expect(page.locator('#panel-dialog-ok')).toHaveText('Delete');
  await page.click('#panel-dialog-cancel');
  await expect(page.locator('#step-list li')).toHaveCount(1);
  await page.locator('#step-list [data-action="delete"]').click();
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#step-list li')).toHaveCount(0);
});

test('an import that is refused is told in the panel', async ({ panelPage: page }) => {
  const file = (name, text) => ({ name, mimeType: 'application/json', buffer: Buffer.from(text) });
  await page.setInputFiles('#import-file-input', file('broken.docent.json', 'not json'));
  await expect(page.locator('#panel-dialog-message')).toContainText('Could not read file');
  await page.click('#panel-dialog-ok');
  await page.setInputFiles('#import-file-input', file('empty.docent.json', '{}'));
  await expect(page.locator('#panel-dialog-message')).toContainText('Import failed');
  await page.click('#panel-dialog-ok');
});

test('a rename the worker refuses is told and the view shows what is held', async ({
  panelPage: page,
  serviceWorker,
}) => {
  await page.locator('#project-list li', { hasText: 'Alpha' }).locator('button').first().click();
  await page.click('#project-title');
  const [{ project_id }] = await stored(serviceWorker);
  await page.evaluate(
    (project_id) => chrome.runtime.sendMessage({ type: 'PROJECT_DELETE', project_id }),
    project_id,
  );
  await page.fill('#panel-dialog-input', 'Too late');
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#panel-dialog-message')).toContainText('Rename failed');
  await page.click('#panel-dialog-ok');
  await expect(page.locator('#view-projects')).toBeVisible();
});
