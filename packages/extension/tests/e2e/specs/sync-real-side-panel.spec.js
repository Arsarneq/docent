/**
 * sync-real-side-panel.spec.js — a sync with the extension's real side panel
 * open, the way a person has it, against a real spawned reference sync server.
 *
 * Every other spec opens the panel's page in a tab. Chrome lists a real side
 * panel as a SIDE_PANEL document, and the cycle's reconcile step waits for
 * every open panel document to report its view (sync protocol SP-19). These
 * tests open the side panel through `helpers/real-side-panel.js` and ask for a
 * manual sync the way the panel does (SYNC_RUN to the service worker).
 * Expected: the cycle runs and pushes, with the side panel alone and with the
 * side panel beside the panel page in a tab.
 */

// Regression: gate run for PR #947 on the PC (2026-12-05) — with the real side
// panel open every sync halted with an internal error after the step bound, as
// the side panel's report of its view was never matched to its document.

import { test as base, expect, chromium } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';
import { startReferenceServer } from '../helpers/reference-server.js';
import { openRealSidePanel } from '../helpers/real-side-panel.js';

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

  extensionId: async ({ context }, use) => {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await use(new URL(worker.url()).host);
  },
});

test.describe('A sync with the real side panel open (extension)', () => {
  let server;

  test.beforeEach(async () => {
    server = await startReferenceServer();
  });

  test.afterEach(async () => {
    await server?.stop();
  });

  /** One project in the extension and the server's address saved, through the worker. */
  async function oneProjectAndTheServer(panel) {
    const created = await panel.send({ type: 'PROJECT_CREATE', name: 'Side panel project' });
    expect(created.ok).toBe(true);
    await panel.opener.evaluate(
      (url) => chrome.storage.local.set({ docentSyncUrl: url }),
      server.baseUrl,
    );
  }

  async function serverProjects() {
    const res = await fetch(`${server.baseUrl}/projects`);
    expect(res.status).toBe(200);
    return res.json();
  }

  test('with only the real side panel open, a manual sync runs and pushes', async ({
    context,
    extensionId,
  }) => {
    const panel = await openRealSidePanel(context, extensionId);
    await oneProjectAndTheServer(panel);
    expect(await panel.panelDocuments()).toEqual({ sidePanel: 1, tab: 0 });

    const answer = await panel.send({ type: 'SYNC_RUN', cycle: 'e2e-real-side-panel' });

    expect(answer.ok).toBe(true);
    expect({ halted: answer.result.halted, haltReason: answer.result.haltReason ?? null }).toEqual({
      halted: false,
      haltReason: null,
    });
    expect(answer.result.pushed).toHaveLength(1);
    expect(await serverProjects()).toHaveLength(1);
  });

  test('with the real side panel and the panel page in a tab both open, a manual sync runs and pushes', async ({
    context,
    extensionId,
  }) => {
    const panel = await openRealSidePanel(context, extensionId);
    await oneProjectAndTheServer(panel);
    const tab = await context.newPage();
    await tab.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await tab.waitForSelector('#view-projects:not(.hidden)', { timeout: 10000 });
    expect(await panel.panelDocuments()).toEqual({ sidePanel: 1, tab: 1 });

    const answer = await panel.send({ type: 'SYNC_RUN', cycle: 'e2e-real-side-panel-and-tab' });

    expect(answer.ok).toBe(true);
    expect({ halted: answer.result.halted, haltReason: answer.result.haltReason ?? null }).toEqual({
      halted: false,
      haltReason: null,
    });
    expect(answer.result.pushed).toHaveLength(1);
    expect(await serverProjects()).toHaveLength(1);
  });
});
