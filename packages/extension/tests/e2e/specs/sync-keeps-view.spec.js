/**
 * sync-keeps-view.spec.js — a manual sync that ends leaves the recording the
 * person opened meanwhile, and its re-record, alone (docent#879, the extension
 * side of the desktop fix).
 *
 * The sync is started on the projects list and held at its first request to
 * the real Reference Sync Server. While it is held the person opens a
 * recording and records in it (and, in the second case, opens a re-record of
 * its step). Then the request is let through and the sync ends. Expected: the
 * recording view (and the re-record banner) still showing, capture still on,
 * and a step committed after the sync ends in the saved project.
 */

import { test as base, expect, chromium } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';
import { startReferenceServer } from '../helpers/reference-server.js';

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
    await use(context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker')));
  },

  panelPage: async ({ context, serviceWorker }, use) => {
    const id = serviceWorker.url().match(/chrome-extension:\/\/([^/]+)/)?.[1];
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/sidepanel/index.html`);
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 10000 });
    await use(page);
    await page.close();
  },
});

const CLICK = {
  type: 'click',
  timestamp: 1000,
  capture_mode: 'dom',
  context_id: 1,
  element: { text: 'X' },
};

async function simulateActions(serviceWorker, actions) {
  await serviceWorker.evaluate(async (acts) => {
    const { pendingActions: existing } = await chrome.storage.local.get('pendingActions');
    const updated = [...(existing || []), ...acts];
    await chrome.storage.local.set({ pendingActions: updated, pendingCount: updated.length });
  }, actions);
}

const capturing = (serviceWorker) =>
  serviceWorker.evaluate(async () => (await chrome.storage.local.get('recording')).recording);

/** Active step narrations of a stored recording, by project and recording name. */
function storedNarrations(serviceWorker, projectName, recordingName) {
  return serviceWorker.evaluate(
    async ([p, r]) => {
      const { projects } = await chrome.storage.local.get('projects');
      const rec = projects.find((x) => x.name === p)?.recordings.find((x) => x.name === r);
      if (!rec) return null;
      const latest = new Map();
      for (const s of rec.steps) {
        const seen = latest.get(s.logical_id);
        if (!seen || s.uuid > seen.uuid) latest.set(s.logical_id, s);
      }
      return [...latest.values()].filter((s) => !s.deleted).map((s) => s.narration);
    },
    [projectName, recordingName],
  );
}

async function commitStep(page, serviceWorker, narration) {
  await simulateActions(serviceWorker, [CLICK]);
  await page.fill('#narration-input', narration);
  await expect(page.locator('#btn-commit-step')).toBeEnabled();
  await page.click('#btn-commit-step');
}

/**
 * A project with one recording and one committed step, left from the projects
 * list (which stops capture), with sync pointed at the server.
 */
async function prepare(page, serviceWorker, baseUrl) {
  await page.click('#btn-new-project');
  await page.fill('#new-project-name', 'Synced');
  await page.click('#btn-new-project-create');
  await page.waitForSelector('#view-project:not(.hidden)');
  await page.click('#btn-new-recording');
  await page.fill('#new-recording-name', 'Flow');
  await page.click('#btn-new-recording-create');
  await page.waitForSelector('#view-recording:not(.hidden)');
  await commitStep(page, serviceWorker, 'Before the sync');
  await expect(page.locator('#step-count')).toHaveText('1');
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)');
  await expect.poll(() => capturing(serviceWorker)).toBe(false);

  await page.click('#btn-settings');
  await page.waitForSelector('#view-settings:not(.hidden)');
  await page.fill('#settings-sync-url', baseUrl);
  await page.click('#btn-settings-sync-save');
  await page.waitForTimeout(300);
  await page.click('#btn-settings-back');
  await page.waitForSelector('#view-projects:not(.hidden)');
}

/** Start a sync and hold its first request to the server; returns the release. */
async function startHeldSync(page, baseUrl) {
  let release;
  const released = new Promise((r) => (release = r));
  let held;
  const reached = new Promise((r) => (held = r));
  let first = true;
  await page.route(`${baseUrl}/**`, async (route) => {
    if (first) {
      first = false;
      held();
      await released;
    }
    await route.continue();
  });
  await expect(page.locator('#btn-sync')).toBeEnabled();
  await page.click('#btn-sync');
  await reached;
  return release;
}

/** Open the stored recording and resume it so it records. */
async function openAndRecord(page) {
  await page.locator('#view-projects [data-action="open"]').click();
  await page.waitForSelector('#view-project:not(.hidden)');
  await page.locator('#view-project [data-action="open"]').click();
  await page.waitForSelector('#view-recording:not(.hidden)');
  await page.click('#btn-toggle-recording');
  await expect(page.locator('#recording-badge')).not.toHaveText('Paused');
}

test.describe('regression_879: a manual sync that ends leaves an open recording alone', () => {
  let server;
  test.beforeAll(async () => {
    server = await startReferenceServer();
  });
  test.afterAll(async () => {
    await server?.stop();
  });

  test('regression_879_sync_ending_keeps_the_recording_opened_during_it', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = [];
    panelPage.on('dialog', (d) => {
      dialogs.push(d.message());
      d.accept();
    });
    await prepare(panelPage, serviceWorker, server.baseUrl);
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openAndRecord(panelPage);
    expect(await capturing(serviceWorker)).toBe(true);

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#view-projects')).toBeHidden();
    expect(await capturing(serviceWorker)).toBe(true);

    await commitStep(panelPage, serviceWorker, 'After the sync');
    await expect
      .poll(() => storedNarrations(serviceWorker, 'Synced', 'Flow'))
      .toEqual(['Before the sync', 'After the sync']);
    expect(dialogs.filter((m) => /failed|halted|paused/i.test(m))).toEqual([]);
  });

  test('regression_879_sync_ending_keeps_the_rerecord_opened_during_it', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = [];
    panelPage.on('dialog', (d) => {
      dialogs.push(d.message());
      d.accept();
    });
    await prepare(panelPage, serviceWorker, server.baseUrl);
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openAndRecord(panelPage);
    await panelPage.locator('#step-list [data-action="edit"]').first().click();
    await expect(panelPage.locator('#rerecord-banner')).toBeVisible();

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#rerecord-banner')).toBeVisible();
    expect(await capturing(serviceWorker)).toBe(true);

    await commitStep(panelPage, serviceWorker, 'Recorded again');
    await expect
      .poll(() => storedNarrations(serviceWorker, 'Synced', 'Flow'))
      .toEqual(['Recorded again']);
    expect(dialogs.filter((m) => /failed|halted|paused/i.test(m))).toEqual([]);
  });
});
