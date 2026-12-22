/**
 * sync-keeps-view.spec.js — what the panel shows when a sync ends while the
 * person was working elsewhere in it.
 *
 * A manual sync is started on the projects list, or a background auto-sync
 * cycle is started by a data event, and held at its first request to the real
 * Reference Sync Server. While it is held the person opens a recording and
 * records in it, opens a re-record of its step, or opens a review of an
 * incoming change. Then the request is let through and the sync ends.
 * Expected: a recording or re-record opened and recording meanwhile meets the
 * reconcile step with capture running, so the cycle halts with its notice and
 * removes nothing; the recording stays showing and capturing, a step committed
 * afterwards is saved, and a project or recording the server removed goes only
 * with the next sync once the person has left it. With no panel open a cycle
 * under a running capture removes nothing either. A project view shows what
 * the sync brought, or, where the sync removed its project, the panel shows the
 * projects list and tells the person once, even when two ends come close
 * together; an open review shows the version the sync brought, closes with a
 * notice when the sync settles it, or closes when it removes its project; and
 * a panel whose recording is paused keeps it paused while another panel
 * records.
 *
 * Work done while a sync runs (sync-protocol SP-6, SP-19): a step committed, a
 * project created, or an incoming change accepted while a cycle is held is
 * still there when the cycle ends, and the next sync pushes it. The sync lock
 * (SP-7): a recording is locked while a recording view in some open panel
 * shows it, so one left for the list with no uncommitted actions is offered
 * for review, while one another panel still shows stays locked. A recording
 * left holding uncommitted actions is locked while it holds them, shown or not: a sync runs around it,
 * with nothing said about them, and offers its change once the actions are
 * gone.
 *
 * The review of a project's rename (#977): for a project held here it shows the
 * incoming name and says accepting changes the name and metadata alone, which
 * the panel can say only once the worker has told it the projects held here.
 * Back pressed while a redraw of that review waits on the worker wins: the
 * projects list stays.
 *
 * The manual hold takes the first request to the server from either side of
 * the extension, so it holds a manual sync wherever the extension runs it.
 */

// Regression: #879 — a sync ending while the person worked elsewhere in the
// panel jumped to the projects list, with capture left running behind it.

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { startReferenceServer } from '../helpers/reference-server.js';
import { installReadyProbe, waitForFrameReady } from '../helpers/frame-ready.js';
import http from 'http';
import { resolveActiveSteps } from '../../../shared/lib/session.js';
import { uuidv7 } from '../../../shared/lib/uuid-v7.js';
import { DISPATCH_COOLDOWN_MS } from '../../../shared/dispatch-cooldown.js';
import { writeRawDump } from '../../../../shared/tests/support/coverage-run.js';
import { onPanelDialog } from '../../../../shared/tests/support/panel-dialog-events.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');
const rawDir = path.resolve(__dirname, '../coverage/raw');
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

  serviceWorker: async ({ context }, use) => {
    await use(context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker')));
  },

  // The panel's scripts are profiled for the suite's e2e coverage (the
  // teardown merges the `sync-keeps-view` dumps).
  panelPage: async ({ context, serviceWorker }, use) => {
    const id = serviceWorker.url().match(/chrome-extension:\/\/([^/]+)/)?.[1];
    const page = await context.newPage();
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await page.goto(`chrome-extension://${id}/sidepanel/index.html`);
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 10000 });
    await use(page);
    // A case that closes the panel, as a person closing it would, leaves no
    // coverage to take.
    if (page.isClosed()) return;
    writeRawDump(
      rawDir,
      'sync-keeps-view',
      coverageCounter++,
      await page.coverage.stopJSCoverage(),
    );
    await page.close();
  },
});

// A schema-valid action: the server keeps what the panel pushes, and the
// pull judges it against the schema.
const NAVIGATE = {
  type: 'navigate',
  timestamp: 1715353599000,
  context_id: 1,
  capture_mode: 'dom',
  nav_type: 'typed',
  url: 'https://example.com/',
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
async function storedNarrations(serviceWorker, projectName, recordingName) {
  const recording = await serviceWorker.evaluate(
    async ([p, r]) => {
      const { projects } = await chrome.storage.local.get('projects');
      return projects.find((x) => x.name === p)?.recordings.find((x) => x.name === r) ?? null;
    },
    [projectName, recordingName],
  );
  return recording && resolveActiveSteps(recording).map((step) => step.narration);
}

async function commitStep(page, serviceWorker, narration) {
  // A message still up leaves the rest of the panel out of reach.
  await expect(page.locator('#panel-dialog')).toBeHidden();
  await simulateActions(serviceWorker, [NAVIGATE]);
  await page.fill('#narration-input', narration);
  await expect(page.locator('#btn-commit-step')).toBeEnabled();
  await page.click('#btn-commit-step');
}

/**
 * A project with one recording and one committed step, left from the projects
 * list (which stops capture), with sync pointed at the server.
 */
async function prepare(page, serviceWorker, baseUrl, { autoAcceptDeletions = false } = {}) {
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
  if (autoAcceptDeletions) await page.check('#toggle-auto-accept-deletions');
  await page.click('#btn-settings-back');
  await page.waitForSelector('#view-projects:not(.hidden)');
}

/**
 * Push, then sync again so the pull finds the same content and both sides
 * agree on a baseline.
 */
async function converge(page) {
  await syncNow(page);
  await syncNow(page);
}

/** Run a sync to its end, unheld. */
async function syncNow(page) {
  await expect(page.locator('#btn-sync')).toBeEnabled();
  await page.click('#btn-sync');
  await expect(page.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });
}

/**
 * Change the project "Synced" stored on the server, as another client's push
 * would: read it with its ETag, change it, and write it back on that ETag.
 */
async function editOnServer(baseUrl, change) {
  const manifest = await (await fetch(`${baseUrl}/projects`)).json();
  const entry = manifest.find((p) => p.name === 'Synced');
  const url = `${baseUrl}/projects/${encodeURIComponent(entry.project_id)}`;
  const read = await fetch(url);
  const payload = await read.json();
  change(payload);
  const write = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'if-match': read.headers.get('etag') },
    body: JSON.stringify(payload),
  });
  expect(write.ok).toBe(true);
}

/** A new version of a step, as an edit on another client writes it. */
function editedStep(step, narration) {
  return { ...step, uuid: uuidv7(), narration, created_at: new Date().toISOString() };
}

/**
 * Hold the first request to the server, whichever of the panel and the
 * service worker makes it; later requests pass. Returns when it is held and
 * the release.
 */
async function holdFirstRequest(context, baseUrl) {
  let release;
  const released = new Promise((r) => (release = r));
  let held;
  const reached = new Promise((r) => (held = r));
  let holding = false;
  await context.route(`${baseUrl}/**`, async (route) => {
    if (holding) {
      await route.continue();
      return;
    }
    holding = true;
    held();
    await released;
    await route.continue();
  });
  return { reached, release: () => release() };
}

/**
 * Start a manual sync and hold its first request to the server; returns the
 * release. The hold does not depend on which side of the extension runs the
 * cycle.
 */
async function startHeldSync(page, baseUrl) {
  const { reached, release } = await holdFirstRequest(page.context(), baseUrl);
  await expect(page.locator('#btn-sync')).toBeEnabled();
  await page.click('#btn-sync');
  await reached;
  return release;
}

/**
 * Count the notices the worker sends every open panel when a cycle it ran
 * ends; returns a wait for the next one after this call.
 */
async function nextCycleEnd(page) {
  const before = await page.evaluate(() => {
    if (window.__cycleEnds === undefined) {
      window.__cycleEnds = 0;
      chrome.runtime.onMessage.addListener((m) => {
        if (m?.type === 'SYNC_CYCLE_ENDED') window.__cycleEnds += 1;
      });
    }
    return window.__cycleEnds;
  });
  return () =>
    expect
      .poll(() => page.evaluate(() => window.__cycleEnds), { timeout: 15000 })
      .toBeGreaterThan(before);
}

/** Active step narrations of a recording in "Synced" as the server stores it. */
async function serverNarrations(baseUrl, recordingName) {
  const manifest = await (await fetch(`${baseUrl}/projects`)).json();
  const entry = manifest.find((p) => p.name === 'Synced');
  const payload = await (
    await fetch(`${baseUrl}/projects/${encodeURIComponent(entry.project_id)}`)
  ).json();
  const recording = payload.recordings.find((r) => r.name === recordingName);
  return recording && resolveActiveSteps(recording).map((step) => step.narration);
}

/** The project names the server stores. */
async function serverProjectNames(baseUrl) {
  return (await (await fetch(`${baseUrl}/projects`)).json()).map((p) => p.name);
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

/**
 * Create a recording "Elsewhere" in a project "Other", for a second panel to
 * record in, and leave it for the list.
 */
async function openElsewhere(page, serviceWorker) {
  await page.click('#btn-new-project');
  await page.fill('#new-project-name', 'Other');
  await page.click('#btn-new-project-create');
  await page.waitForSelector('#view-project:not(.hidden)');
  await page.click('#btn-new-recording');
  await page.fill('#new-recording-name', 'Elsewhere');
  await page.click('#btn-new-recording-create');
  await page.waitForSelector('#view-recording:not(.hidden)');
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)');
  await expect.poll(() => capturing(serviceWorker)).toBe(false);
}

/** Open the project "Synced" from the projects list. */
async function openSynced(page) {
  await page
    .locator('#view-projects li', { hasText: 'Synced' })
    .locator('[data-action="open"]')
    .click();
  await page.waitForSelector('#view-project:not(.hidden)');
}

/** Open "Flow" in "Synced" from the projects list and resume it so it records. */
async function openSyncedFlowAndRecord(page) {
  await openSynced(page);
  await page.locator('#view-project [data-action="open"]').click();
  await page.waitForSelector('#view-recording:not(.hidden)');
  await page.click('#btn-toggle-recording');
  await expect(page.locator('#recording-badge')).not.toHaveText('Paused');
}

/**
 * Hold the service worker's first request to the server; the panel's own
 * requests pass. Returns when it is held and the release.
 */
async function holdWorkerRequest(context, baseUrl) {
  let release;
  const released = new Promise((r) => (release = r));
  let held;
  const reached = new Promise((r) => (held = r));
  let holding = false;
  await context.route(`${baseUrl}/**`, async (route) => {
    if (holding || !route.request().serviceWorker()) {
      await route.continue();
      return;
    }
    holding = true;
    held();
    await released;
    await route.continue();
  });
  return { reached, release: () => release() };
}

/** Remove every project stored on the server, as other clients deleting them would. */
async function resetServer(baseUrl) {
  const reset = await fetch(`${baseUrl}/__debug/reset`, { method: 'POST' });
  expect(reset.ok).toBe(true);
}

/** The panel's dialogs, collected and accepted. */
async function collectDialogs(page) {
  const dialogs = [];
  await onPanelDialog(page, (d) => {
    dialogs.push(d.message());
    d.accept();
  });
  return dialogs;
}

/**
 * "Synced" agreed with the server, then another client edits the step of
 * "Flow": a sync leaves the edit pending for review.
 */
async function leaveReviewPending(page, serviceWorker, baseUrl, dialogs, options = {}) {
  await prepare(page, serviceWorker, baseUrl, options);
  await converge(page);
  await editOnServer(baseUrl, (payload) => {
    payload.recordings[0].steps.push(editedStep(payload.recordings[0].steps[0], 'Edited second'));
  });
  await syncNow(page);
  expect(dialogs.at(-1)).toMatch(/to review/);
}

/** Open the pending review of "Flow" from the projects list; returns the workflow view. */
async function openSyncedReview(page) {
  await openSynced(page);
  await page.locator('#view-project .attention-badge').first().click();
  const workflow = page.locator('#view-sync-workflow');
  await expect(workflow).toBeVisible();
  return workflow;
}

/** Auto-sync on: a passing connection test, then the toggle. */
async function turnAutoSyncOn(page) {
  await page.click('#btn-settings');
  await page.waitForSelector('#view-settings:not(.hidden)');
  await page.click('#btn-test-connection');
  await expect(page.locator('#toggle-auto-sync')).toBeEnabled({ timeout: 10000 });
  await page.check('#toggle-auto-sync');
  await page.click('#btn-settings-back');
  await page.waitForSelector('#view-projects:not(.hidden)');
}

/**
 * A new project is a data event: the worker starts a cycle, which `reached`
 * says is held. Back on the projects list after.
 */
async function startCycleByDataEvent(page, reached) {
  await page.click('#btn-new-project');
  await page.fill('#new-project-name', 'Third');
  await page.click('#btn-new-project-create');
  await page.waitForSelector('#view-project:not(.hidden)');
  await reached;
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)');
}

/** The worker's stored projects, by name. */
const storedProjectNames = (serviceWorker) =>
  serviceWorker.evaluate(async () =>
    ((await chrome.storage.local.get('projects')).projects ?? []).map((p) => p.name),
  );

/** The notice a sync that meets a running capture shows (SP-7). */
const HALTED = "Sync paused while you're recording. Stop capture, then sync again.";

/** Pause the recording the panel shows and leave it for the projects list. */
async function leaveForList(page, serviceWorker) {
  if ((await page.locator('#recording-badge').textContent()) !== 'Paused') {
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Paused');
  }
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)');
  await expect.poll(() => capturing(serviceWorker)).toBe(false);
}

/** From here on, or until released, the worker gives the panel no projects. */
async function loseTheProjectsAnswer(page) {
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage;
    window.__giveProjects = () => (chrome.runtime.sendMessage = send);
    chrome.runtime.sendMessage = (message, ...rest) =>
      message?.type === 'PROJECTS_GET_ALL'
        ? Promise.reject(new Error('no answer'))
        : send.call(chrome.runtime, message, ...rest);
  });
  return () => page.evaluate(() => void window.__giveProjects());
}

test.describe('regression_879: what the panel shows when a manual sync ends', () => {
  // A server per test: a server shared across tests hands the second test the
  // first test's pushed project, and its pull then judges data this spec wrote.
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  test('regression_879_sync_meeting_a_capture_started_during_it_halts_and_keeps_the_recording', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl);
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openAndRecord(panelPage);
    expect(await capturing(serviceWorker)).toBe(true);
    const before = dialogs.length;

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    // Capture runs at the reconcile step, so the cycle halts (SP-7): the
    // person is told, and the recording and its capture stay as they were.
    expect(dialogs.slice(before)).toEqual([HALTED]);
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#view-projects')).toBeHidden();
    expect(await capturing(serviceWorker)).toBe(true);

    await commitStep(panelPage, serviceWorker, 'After the sync');
    await expect
      .poll(() => storedNarrations(serviceWorker, 'Synced', 'Flow'))
      .toEqual(['Before the sync', 'After the sync']);
  });

  test('regression_879_sync_meeting_a_capture_started_during_it_halts_and_keeps_the_rerecord', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl);
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openAndRecord(panelPage);
    await panelPage.locator('#step-list [data-action="edit"]').first().click();
    await expect(panelPage.locator('#rerecord-banner')).toBeVisible();
    const before = dialogs.length;

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    expect(dialogs.slice(before)).toEqual([HALTED]);

    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#rerecord-banner')).toBeVisible();
    expect(await capturing(serviceWorker)).toBe(true);

    await commitStep(panelPage, serviceWorker, 'Recorded again');
    await expect
      .poll(() => storedNarrations(serviceWorker, 'Synced', 'Flow'))
      .toEqual(['Recorded again']);
  });
  test('regression_879_sync_removes_the_project_of_a_recording_opened_during_it_only_once_left', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl, { autoAcceptDeletions: true });
    await converge(panelPage);
    // The project is removed on the server after the two sides converged.
    await resetServer(server.baseUrl);
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openSyncedFlowAndRecord(panelPage);
    const before = dialogs.length;

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    // Capture runs at the reconcile step: the cycle halts and removes nothing.
    expect(dialogs.slice(before)).toEqual([HALTED]);
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    expect(await capturing(serviceWorker)).toBe(true);

    // Left for the list, the next sync removes it.
    await leaveForList(panelPage, serviceWorker);
    await syncNow(panelPage);
    await expect(panelPage.locator('#view-projects li', { hasText: 'Synced' })).toHaveCount(0);
    expect(await storedProjectNames(serviceWorker)).not.toContain('Synced');
  });

  test('regression_879_sync_removes_a_recording_opened_during_it_only_once_left', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl, { autoAcceptDeletions: true });
    await converge(panelPage);
    // Only the recording is removed on the server; its project stays.
    await editOnServer(server.baseUrl, (payload) => {
      payload.recordings = payload.recordings.filter((r) => r.name !== 'Flow');
    });
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openSyncedFlowAndRecord(panelPage);
    const before = dialogs.length;

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    expect(dialogs.slice(before)).toEqual([HALTED]);
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);

    // Left for the list, the next sync removes the recording and keeps its project.
    await leaveForList(panelPage, serviceWorker);
    await syncNow(panelPage);
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toBeNull();
    await openSynced(panelPage);
    await expect(panelPage.locator('#view-project [data-action="open"]')).toHaveCount(0);
  });

  /**
   * A review of "Flow" made by one sync, opened while the next sync is held,
   * which brings a newer version of the same step. Returns what the case reads.
   */
  async function openReviewDuringHeldSync(
    page,
    serviceWorker,
    { autoAcceptUpdates = false, coveredBySettings = false, givenNoProjects = false } = {},
  ) {
    const dialogs = await collectDialogs(page);
    await leaveReviewPending(page, serviceWorker, server.baseUrl, dialogs);
    // Another client edits it again before the next sync ends.
    await editOnServer(server.baseUrl, (payload) => {
      payload.recordings[0].steps.push(editedStep(payload.recordings[0].steps[0], 'Edited third'));
    });
    if (autoAcceptUpdates) {
      await page.click('#btn-settings');
      await page.waitForSelector('#view-settings:not(.hidden)');
      await page.check('#toggle-auto-accept-updates');
      await page.click('#btn-settings-back');
      await page.waitForSelector('#view-projects:not(.hidden)');
    }
    const release = await startHeldSync(page, server.baseUrl);

    const workflow = await openSyncedReview(page);
    await expect(workflow).toContainText('Edited second');
    if (givenNoProjects) await loseTheProjectsAnswer(page);
    if (coveredBySettings) {
      await page.click('#btn-settings');
      await page.waitForSelector('#view-settings:not(.hidden)');
    }
    const before = dialogs.length;

    release();
    await expect(page.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });
    return { workflow, after: () => dialogs.slice(before) };
  }

  test('regression_879_sync_bringing_a_newer_version_redraws_the_open_review', async ({
    panelPage,
    serviceWorker,
  }) => {
    // Local unchanged and auto-accept off: the item still needs resolving.
    const { workflow } = await openReviewDuringHeldSync(panelPage, serviceWorker);
    await expect(workflow).toBeVisible();
    await expect(workflow).toContainText('Edited third');
    await expect(workflow).not.toContainText('Edited second');
  });

  test('regression_noissue_a_review_covered_by_settings_shows_the_newer_version_on_the_way_back', async ({
    panelPage,
    serviceWorker,
  }) => {
    const { workflow } = await openReviewDuringHeldSync(panelPage, serviceWorker, {
      coveredBySettings: true,
    });
    await panelPage.click('#btn-settings-back');
    await expect(workflow).toBeVisible();
    await expect(workflow).toContainText('Edited third');
    await expect(workflow).not.toContainText('Edited second');
  });

  test('regression_noissue_a_review_settled_while_settings_covers_it_is_left_with_a_notice', async ({
    panelPage,
    serviceWorker,
  }) => {
    const { workflow, after } = await openReviewDuringHeldSync(panelPage, serviceWorker, {
      autoAcceptUpdates: true,
      coveredBySettings: true,
    });
    // The Settings toggle goes back too.
    await panelPage.click('#btn-settings');
    await expect(panelPage.locator('#view-project')).toBeVisible();
    await expect(workflow).toBeHidden();
    await expect.poll(() => after().filter((m) => /nothing to resolve/.test(m))).toHaveLength(1);
  });

  test('regression_879_sync_settling_the_open_review_closes_it_and_says_so', async ({
    panelPage,
    serviceWorker,
  }) => {
    // Auto-accept updates on: the sync applies the newer version, so nothing
    // is left to resolve.
    const { workflow, after } = await openReviewDuringHeldSync(panelPage, serviceWorker, {
      autoAcceptUpdates: true,
    });
    await expect(workflow).toBeHidden();
    // A message of its own that names the item, beside the summary.
    await expect.poll(() => after().some((m) => /Flow/.test(m))).toBe(true);
    await expect
      .poll(() => storedNarrations(serviceWorker, 'Synced', 'Flow'))
      .toEqual(['Edited third']);
  });

  test('regression_1180_a_sync_settling_the_open_review_closes_it_also_when_the_worker_gives_no_projects', async ({
    panelPage,
    serviceWorker,
  }) => {
    const { workflow, after } = await openReviewDuringHeldSync(panelPage, serviceWorker, {
      autoAcceptUpdates: true,
      givenNoProjects: true,
    });
    await expect(workflow).toBeHidden();
    await expect
      .poll(() => after())
      .toContain('The sync left nothing to resolve for the item you had open.');
    expect(after().filter((m) => /Sync failed/.test(m))).toEqual([]);
  });

  test('regression_879_sync_ending_on_a_project_view_keeps_it_and_shows_what_the_sync_brought', async ({
    panelPage,
    serviceWorker,
  }) => {
    await onPanelDialog(panelPage, (d) => d.accept());
    await prepare(panelPage, serviceWorker, server.baseUrl);
    await converge(panelPage);
    // Another client adds a recording to "Synced".
    await editOnServer(server.baseUrl, (payload) => {
      const [flow] = payload.recordings;
      payload.recordings.push({
        ...flow,
        recording_id: uuidv7(),
        name: 'Added',
        // The copied steps take ids of their own.
        steps: flow.steps.map((step) => editedStep(step, step.narration)),
      });
    });
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openSynced(panelPage);
    await expect(panelPage.locator('#view-project')).not.toContainText('Added');

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    await expect(panelPage.locator('#view-project')).toBeVisible();
    await expect(panelPage.locator('#view-project')).toContainText('Added');
  });

  test('regression_879_sync_does_not_remove_the_recording_of_a_rerecord_opened_during_it', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl, { autoAcceptDeletions: true });
    await converge(panelPage);
    // Only the recording is removed on the server; its project stays.
    await editOnServer(server.baseUrl, (payload) => {
      payload.recordings = payload.recordings.filter((r) => r.name !== 'Flow');
    });
    const release = await startHeldSync(panelPage, server.baseUrl);

    await openSyncedFlowAndRecord(panelPage);
    await panelPage.locator('#step-list [data-action="edit"]').first().click();
    await expect(panelPage.locator('#rerecord-banner')).toBeVisible();
    const before = dialogs.length;

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    // The cycle halts on the running capture: the re-record stays open and
    // capturing, and a step recorded again is saved.
    expect(dialogs.slice(before)).toEqual([HALTED]);
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#rerecord-banner')).toBeVisible();
    expect(await capturing(serviceWorker)).toBe(true);
    await commitStep(panelPage, serviceWorker, 'Recorded again');
    await expect
      .poll(() => storedNarrations(serviceWorker, 'Synced', 'Flow'))
      .toEqual(['Recorded again']);
  });

  test('regression_879_sync_removing_the_project_of_the_open_review_closes_it_and_says_so', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs, {
      autoAcceptDeletions: true,
    });
    // Then the project is removed on the server.
    await resetServer(server.baseUrl);
    const release = await startHeldSync(panelPage, server.baseUrl);

    const workflow = await openSyncedReview(panelPage);
    const before = dialogs.length;

    release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    await expect(workflow).toBeHidden();
    await expect(panelPage.locator('#view-projects')).toBeVisible();
    await expect(panelPage.locator('#view-projects li', { hasText: 'Synced' })).toHaveCount(0);
    await expect.poll(() => dialogs.slice(before).some((m) => /Synced/.test(m))).toBe(true);
  });
});

test.describe('regression_879: what the panel shows when a background sync ends', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  /**
   * Auto-sync on with the projects removed on the server, a cycle held, and
   * "Flow" open and recording in the panel. Returns the release.
   */
  async function recordWhileCycleHeld(context, panelPage, serviceWorker) {
    await prepare(panelPage, serviceWorker, server.baseUrl, { autoAcceptDeletions: true });
    await converge(panelPage);
    await turnAutoSyncOn(panelPage);
    await resetServer(server.baseUrl);
    const { reached, release } = await holdWorkerRequest(context, server.baseUrl);
    await startCycleByDataEvent(panelPage, reached);
    await openSyncedFlowAndRecord(panelPage);
    expect(await capturing(serviceWorker)).toBe(true);
    return release;
  }

  test('regression_879_background_sync_removes_the_project_of_a_recording_opened_during_it_only_once_left', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    await collectDialogs(panelPage);
    const release = await recordWhileCycleHeld(context, panelPage, serviceWorker);
    const ended = await nextCycleEnd(panelPage);

    release();
    await ended();

    // Capture runs at the reconcile step: the cycle halts and removes nothing.
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    expect(await capturing(serviceWorker)).toBe(true);

    // Pausing stops capture and requests no cycle. Leaving the view starts
    // the next cycle, once the halted cycle's cooldown is out (syncAgain says
    // why), and that one removes the project.
    await panelPage.click('#btn-toggle-recording');
    await expect(panelPage.locator('#recording-badge')).toHaveText('Paused');
    await panelPage.waitForTimeout(DISPATCH_COOLDOWN_MS);
    await leaveForList(panelPage, serviceWorker);
    await expect
      .poll(() => storedProjectNames(serviceWorker), { timeout: 15000 })
      .not.toContain('Synced');
    await expect(panelPage.locator('#view-projects li', { hasText: 'Synced' })).toHaveCount(0);
  });

  test('regression_879_background_sync_with_no_panel_open_removes_nothing_under_a_running_capture', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    await onPanelDialog(panelPage, (d) => d.accept());
    const release = await recordWhileCycleHeld(context, panelPage, serviceWorker);
    // A second panel on the projects list hears the cycle end.
    const observer = await context.newPage();
    await observer.goto(panelPage.url());
    await observer.waitForSelector('#view-projects:not(.hidden)');
    const ended = await nextCycleEnd(observer);
    // The person closes the panel while it records; closing it leaves capture on.
    await panelPage.close();
    expect(await capturing(serviceWorker)).toBe(true);

    release();
    await ended();
    expect(await storedProjectNames(serviceWorker)).toContain('Synced');
    expect(await capturing(serviceWorker)).toBe(true);
    await observer.close();
  });

  test('regression_879_background_sync_ends_close_together_tell_the_person_once', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    // A project view is not locked, so a cycle can remove the project it shows.
    await prepare(panelPage, serviceWorker, server.baseUrl, { autoAcceptDeletions: true });
    await converge(panelPage);
    await turnAutoSyncOn(panelPage);
    await resetServer(server.baseUrl);
    const { reached, release } = await holdWorkerRequest(context, server.baseUrl);
    await startCycleByDataEvent(panelPage, reached);
    await openSynced(panelPage);
    // The worker's own end message is held back, so the two ends below reach
    // the panel together, whatever time the cycle's own one would take.
    await serviceWorker.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message, ...rest) =>
        message?.type === 'SYNC_CYCLE_ENDED' ? Promise.resolve() : send(message, ...rest);
      globalThis.__sendEnd = () => send({ type: 'SYNC_CYCLE_ENDED' }).catch(() => {});
    });
    const before = dialogs.length;

    release();
    await expect
      .poll(() => storedProjectNames(serviceWorker), { timeout: 15000 })
      .not.toContain('Synced');
    // Two ends at once, as two cycles ending close together would send.
    await serviceWorker.evaluate(() =>
      Promise.all([globalThis.__sendEnd(), globalThis.__sendEnd()]),
    );

    await expect(panelPage.locator('#view-projects')).toBeVisible();
    await expect.poll(() => dialogs.slice(before).filter((m) => /Synced/.test(m)).length).toBe(1);
    // A second notice, were the ends not taken one at a time, comes within this.
    await panelPage.waitForTimeout(1000);
    expect(dialogs.slice(before).filter((m) => /Synced/.test(m))).toHaveLength(1);
    await expect(panelPage.locator('#view-project')).toBeHidden();
  });

  // Regression: #914 — a project deleted on the server was removed while one
  // of its recordings was open.
  test('regression_914_background_cycle_holds_the_deleted_project_of_the_recording_open_and_paused', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl, { autoAcceptDeletions: true });
    await converge(panelPage);
    await turnAutoSyncOn(panelPage);

    // "Flow" is open in the recording view and records.
    await openSyncedFlowAndRecord(panelPage);
    // The project is deleted on the server meanwhile.
    await resetServer(server.baseUrl);
    // Note when the worker's cycle ends.
    await panelPage.evaluate(() => {
      window.__cycleEnded = false;
      chrome.runtime.onMessage.addListener((m) => {
        if (m?.type === 'SYNC_CYCLE_ENDED') window.__cycleEnded = true;
      });
    });
    const before = dialogs.length;
    // Pausing stops capture; the ~60 s backstop, fired now, runs a cycle while
    // "Flow" is open.
    await panelPage.click('#btn-toggle-recording');
    await expect(panelPage.locator('#recording-badge')).toHaveText('Paused');
    await new Promise((r) => setTimeout(r, DISPATCH_COOLDOWN_MS));
    await serviceWorker.evaluate(() =>
      chrome.alarms.create('docent-auto-sync-backstop', { when: Date.now() }),
    );
    await expect
      .poll(() => panelPage.evaluate(() => window.__cycleEnded), { timeout: 15000 })
      .toBe(true);

    // The open recording locks its project (SP-7): the deletion is neither
    // applied nor offered, and the project is not pushed back.
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#recording-badge')).toHaveText('Paused');
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    expect(dialogs.slice(before)).toEqual([]);
    const manifest = await (await fetch(`${server.baseUrl}/projects`)).json();
    expect(manifest.map((p) => p.name)).not.toContain('Synced');
    // Read here, before leaving starts the cycle that settles it.
    await expect(panelPage.locator('#sync-left-out')).toContainText(
      '"Flow" in "Synced", a project deleted on the server, was open',
    );
    await panelPage.click('#bc-projects');
    await panelPage.waitForSelector('#view-projects:not(.hidden)');
    await expect(
      panelPage.locator('#view-projects li', { hasText: 'Synced' }).locator('.attention-badge'),
    ).toHaveCount(0);
  });
});

test.describe('regression_879: a sync ending in one panel while another records', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  test('regression_879_sync_ending_keeps_this_panels_paused_recording_paused', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    await onPanelDialog(panelPage, (d) => d.accept());
    await prepare(panelPage, serviceWorker, server.baseUrl);
    // A second recording, in its own project, for the other panel to record in.
    await openElsewhere(panelPage, serviceWorker);
    await converge(panelPage);

    // This panel starts a sync and, while it is held, opens "Flow" and leaves it paused.
    const release = await startHeldSync(panelPage, server.baseUrl);
    await panelPage
      .locator('#view-projects .card-item', { hasText: 'Synced' })
      .locator('[data-action="open"]')
      .click();
    await panelPage.waitForSelector('#view-project:not(.hidden)');
    await panelPage.locator('#view-project [data-action="open"]').click();
    await panelPage.waitForSelector('#view-recording:not(.hidden)');
    await expect(panelPage.locator('#recording-badge')).toHaveText('Paused');

    // A second panel, as in another window, opens "Elsewhere" and records.
    const other = await context.newPage();
    await other.goto(panelPage.url());
    await other.waitForSelector('#view-projects:not(.hidden)');
    await other
      .locator('#view-projects .card-item', { hasText: 'Other' })
      .locator('[data-action="open"]')
      .click();
    await other.waitForSelector('#view-project:not(.hidden)');
    await other.locator('#view-project [data-action="open"]').click();
    await other.waitForSelector('#view-recording:not(.hidden)');
    await other.click('#btn-toggle-recording');
    await expect(other.locator('#recording-badge')).not.toHaveText('Paused');
    expect(await capturing(serviceWorker)).toBe(true);

    release();
    await expect
      .poll(() => panelPage.locator('#btn-sync').textContent(), { timeout: 15000 })
      .toBe('Sync');

    // This panel still shows "Flow", paused: the recording is the other panel's.
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#recording-badge')).toHaveText('Paused');
    await other.close();
  });
});

/**
 * A cycle started and held at its first request to the server: a manual sync
 * from the projects list, or an automatic cycle started by a data event (a new
 * project "Third", after which the panel is back on the list). Returns the
 * release and a wait for the cycle's end.
 */
async function startHeldCycle(mode, context, page, baseUrl) {
  if (mode === 'manual') {
    const release = await startHeldSync(page, baseUrl);
    return {
      release,
      ended: () => expect(page.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 }),
    };
  }
  const { reached, release } = await holdFirstRequest(context, baseUrl);
  await startCycleByDataEvent(page, reached);
  const ended = await nextCycleEnd(page);
  return { release, ended };
}

/**
 * The next sync, from the projects list: a manual sync, or, with auto-sync on
 * (which hides the manual button), the cycle a new project "Later" starts. A
 * data event inside the scheduler's cooldown after a cycle waits for the next
 * trigger or the ~60 s backstop (sync-scheduler.js), so the automatic one
 * waits out that cooldown first: the product's own rule, with nothing in the
 * panel to wait on.
 */
async function syncAgain(mode, page) {
  if (mode === 'manual') {
    await syncNow(page);
    return;
  }
  await page.waitForTimeout(DISPATCH_COOLDOWN_MS);
  const ended = await nextCycleEnd(page);
  await page.click('#btn-new-project');
  await page.fill('#new-project-name', 'Later');
  await page.click('#btn-new-project-create');
  await page.waitForSelector('#view-project:not(.hidden)');
  await ended();
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)');
}

/** "Synced" agreed with the server, with auto-sync on for an automatic cycle. */
async function agreed(mode, page, serviceWorker, baseUrl) {
  await prepare(page, serviceWorker, baseUrl);
  await converge(page);
  if (mode === 'automatic') await turnAutoSyncOn(page);
}

for (const mode of ['manual', 'automatic']) {
  test.describe(`regression_910: work done while a ${mode} sync runs is kept`, () => {
    let server;
    test.beforeEach(async () => {
      server = await startReferenceServer();
    });
    test.afterEach(async () => {
      await server?.stop();
    });

    test(`regression_910_${mode}_sync_keeps_a_step_committed_while_it_runs`, async ({
      context,
      panelPage,
      serviceWorker,
    }) => {
      const dialogs = await collectDialogs(panelPage);
      await agreed(mode, panelPage, serviceWorker, server.baseUrl);
      const { release, ended } = await startHeldCycle(mode, context, panelPage, server.baseUrl);

      // While it is held the person records a step in "Flow" and pauses.
      await openSyncedFlowAndRecord(panelPage);
      await commitStep(panelPage, serviceWorker, 'During the sync');
      await expect(panelPage.locator('#step-count')).toHaveText('2');
      await panelPage.click('#btn-toggle-recording');
      await expect(panelPage.locator('#recording-badge')).toHaveText('Paused');

      release();
      await ended();

      await expect(panelPage.locator('#view-recording')).toBeVisible();
      await expect(panelPage.locator('#step-count')).toHaveText('2');
      expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual([
        'Before the sync',
        'During the sync',
      ]);
      // Left for the list, the next sync pushes it.
      await panelPage.click('#bc-projects');
      await panelPage.waitForSelector('#view-projects:not(.hidden)');
      await syncAgain(mode, panelPage);
      await expect
        .poll(() => serverNarrations(server.baseUrl, 'Flow'))
        .toEqual(['Before the sync', 'During the sync']);
      expect(dialogs.filter((m) => /failed|halted|conflict|error/i.test(m))).toEqual([]);
    });

    test(`regression_910_${mode}_sync_keeps_a_project_created_while_it_runs`, async ({
      context,
      panelPage,
      serviceWorker,
    }) => {
      const dialogs = await collectDialogs(panelPage);
      await agreed(mode, panelPage, serviceWorker, server.baseUrl);
      const { release, ended } = await startHeldCycle(mode, context, panelPage, server.baseUrl);

      await panelPage.click('#btn-new-project');
      await panelPage.fill('#new-project-name', 'Made meanwhile');
      await panelPage.click('#btn-new-project-create');
      await panelPage.waitForSelector('#view-project:not(.hidden)');

      release();
      await ended();

      await expect(panelPage.locator('#view-project')).toBeVisible();
      expect(await storedProjectNames(serviceWorker)).toContain('Made meanwhile');
      await panelPage.click('#bc-projects');
      await panelPage.waitForSelector('#view-projects:not(.hidden)');
      await expect(
        panelPage.locator('#view-projects li', { hasText: 'Made meanwhile' }),
      ).toHaveCount(1);
      await syncAgain(mode, panelPage);
      await expect.poll(() => serverProjectNames(server.baseUrl)).toContain('Made meanwhile');
      expect(dialogs.filter((m) => /failed|halted|conflict|error/i.test(m))).toEqual([]);
    });
  });
}

test.describe('regression_912: the sync lock is the recordings a recording view shows', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  /** "Synced" agreed with the server, then another client edits the step of "Flow". */
  async function changedElsewhere(page, serviceWorker, { auto = false } = {}) {
    await prepare(page, serviceWorker, server.baseUrl);
    await converge(page);
    if (auto) await turnAutoSyncOn(page);
    await editOnServer(server.baseUrl, (payload) => {
      payload.recordings[0].steps.push(
        editedStep(payload.recordings[0].steps[0], 'Edited elsewhere'),
      );
    });
  }

  const syncedBadge = (page) =>
    page.locator('#view-projects li', { hasText: 'Synced' }).locator('.attention-badge');

  test('regression_912_manual_sync_offers_the_recording_last_opened_once_left', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    // "Flow" is the recording last opened; prepare leaves it for the list.
    await changedElsewhere(panelPage, serviceWorker);

    await syncNow(panelPage);

    // Nothing is open in a recording view, so nothing is locked (SP-7). With
    // auto-accept off, the change is held for review and local stays as it was.
    expect(dialogs.at(-1)).toMatch(/1 change to review/);
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    await expect(syncedBadge(panelPage)).toHaveCount(1);
  });

  test('regression_912_automatic_sync_offers_the_recording_last_opened_once_left', async ({
    panelPage,
    serviceWorker,
  }) => {
    await collectDialogs(panelPage);
    await changedElsewhere(panelPage, serviceWorker, { auto: true });

    // The person opens "Flow" and leaves it for the list: leaving starts a cycle.
    await openSynced(panelPage);
    await panelPage.locator('#view-project [data-action="open"]').click();
    await panelPage.waitForSelector('#view-recording:not(.hidden)');
    const ended = await nextCycleEnd(panelPage);
    await panelPage.click('#bc-projects');
    await panelPage.waitForSelector('#view-projects:not(.hidden)');
    await ended();

    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    await expect(syncedBadge(panelPage)).toHaveCount(1);
  });

  test('regression_912_the_lock_holds_while_another_panel_shows_the_recording', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    await collectDialogs(panelPage);
    await changedElsewhere(panelPage, serviceWorker);

    // This panel shows "Flow", as in one window.
    await openSynced(panelPage);
    await panelPage.locator('#view-project [data-action="open"]').click();
    await panelPage.waitForSelector('#view-recording:not(.hidden)');

    // A second panel, as in another window, opens "Flow" too and leaves it for the list.
    const other = await context.newPage();
    const otherDialogs = await collectDialogs(other);
    await other.goto(panelPage.url());
    await other.waitForSelector('#view-projects:not(.hidden)');
    await openSynced(other);
    await other.locator('#view-project [data-action="open"]').click();
    await other.waitForSelector('#view-recording:not(.hidden)');
    await other.click('#bc-projects');
    await other.waitForSelector('#view-projects:not(.hidden)');

    // A sync from the second panel: "Flow" is still shown in the first, so it
    // is locked: the change is neither applied nor offered.
    await syncNow(other);
    expect(otherDialogs.at(-1)).not.toMatch(/to review/);
    expect(otherDialogs.at(-1)).toContain('Left out 1 recording.');
    expect(otherDialogs.at(-1)).toContain('"Flow" in "Synced" was open');
    await expect(other.locator('#sync-left-out')).toBeVisible();
    await expect(other.locator('#sync-left-out')).toContainText('"Flow" in "Synced" was open');
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    await expect(syncedBadge(other)).toHaveCount(0);

    // Once the first panel leaves it too, the next sync offers it.
    await panelPage.click('#bc-projects');
    await panelPage.waitForSelector('#view-projects:not(.hidden)');
    await syncNow(other);
    expect(otherDialogs.at(-1)).toMatch(/1 change to review/);
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    await expect(syncedBadge(other)).toHaveCount(1);
    expect(otherDialogs.at(-1)).not.toMatch(/left out/i);
    await expect(other.locator('#sync-left-out')).toBeHidden();
    await other.close();
  });

  // Regression: https://github.com/Arsarneq/docent/issues/1168
  for (const mode of ['manual', 'automatic']) {
    test(`regression_1168_${mode}_sync_names_the_recording_another_panel_has_open`, async ({
      context,
      panelPage,
      serviceWorker,
    }) => {
      const dialogs = await collectDialogs(panelPage);
      await prepare(panelPage, serviceWorker, server.baseUrl);
      await converge(panelPage);
      if (mode === 'automatic') await turnAutoSyncOn(panelPage);

      // The other panel, as in another window, commits a step in "Flow" and
      // pauses with the recording open.
      const other = await context.newPage();
      await collectDialogs(other);
      await other.goto(panelPage.url());
      await other.waitForSelector('#view-projects:not(.hidden)');
      await openSyncedFlowAndRecord(other);
      await commitStep(other, serviceWorker, 'Committed there');
      await expect(other.locator('#step-count')).toHaveText('2');
      await other.click('#btn-toggle-recording');
      await expect(other.locator('#recording-badge')).toHaveText('Paused');

      const named = '"Flow" in "Synced" was open';
      if (mode === 'manual') {
        await syncNow(panelPage);
        expect(dialogs.at(-1)).toMatch(/^Pulled 1 project\. Left out 1 recording\./);
        expect(dialogs.at(-1)).toContain(named);
      } else {
        await new Promise((r) => setTimeout(r, DISPATCH_COOLDOWN_MS));
        const ended = await nextCycleEnd(panelPage);
        await serviceWorker.evaluate(() =>
          chrome.alarms.create('docent-auto-sync-backstop', { when: Date.now() }),
        );
        await ended();
      }
      const leftOut = panelPage.locator('#sync-left-out');
      await expect(leftOut).toBeVisible();
      await expect(leftOut).toContainText(named);
      expect(await serverNarrations(server.baseUrl, 'Flow')).toEqual(['Before the sync']);

      // Left there, the next sync sends the step and names nothing.
      await new Promise((r) => setTimeout(r, mode === 'automatic' ? DISPATCH_COOLDOWN_MS : 0));
      await other.click('#bc-projects');
      await other.waitForSelector('#view-projects:not(.hidden)');
      if (mode === 'manual') {
        await syncNow(panelPage);
        expect(dialogs.at(-1)).toBe('Pushed 1 project. Pulled 1 project.');
      }
      await expect
        .poll(() => serverNarrations(server.baseUrl, 'Flow'), { timeout: 15000 })
        .toEqual(['Before the sync', 'Committed there']);
      await expect(leftOut).toBeHidden();
      await other.close();
    });
  }
});

test.describe('regression_910: a decision taken while an automatic cycle runs is kept', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  test('regression_910_automatic_sync_keeps_a_review_accepted_while_it_runs', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs);
    await turnAutoSyncOn(panelPage);
    const { release, ended } = await startHeldCycle(
      'automatic',
      context,
      panelPage,
      server.baseUrl,
    );

    // While the cycle is held the person accepts the incoming change.
    const workflow = await openSyncedReview(panelPage);
    await workflow.locator('[data-action="accept-review"]').first().click();
    await expect
      .poll(() => storedNarrations(serviceWorker, 'Synced', 'Flow'))
      .toEqual(['Edited second']);

    release();
    await ended();

    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Edited second']);
    await panelPage.click('#bc-projects');
    await panelPage.waitForSelector('#view-projects:not(.hidden)');
    await expect(
      panelPage.locator('#view-projects li', { hasText: 'Synced' }).locator('.attention-badge'),
    ).toHaveCount(0);
  });
});

test.describe('a recording that holds uncommitted actions is locked while it holds them', () => {
  let server;
  // A page to record a real click on: the worker counts the pending actions
  // it is sent by the recorder, not ones written to storage beside it.
  let site;
  let siteUrl;
  test.beforeEach(async () => {
    server = await startReferenceServer();
    site = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Site</title><button id="go">Go</button>');
    });
    await new Promise((r) => site.listen(0, '127.0.0.1', r));
    siteUrl = `http://127.0.0.1:${site.address().port}/`;
  });
  test.afterEach(async () => {
    await server?.stop();
    site.closeAllConnections();
    await new Promise((r) => site.close(r));
  });

  /**
   * "Synced" agreed with the server; actions captured into "Flow", which is
   * paused and left by the breadcrumb with them uncommitted; then another
   * client edits its step.
   */
  async function leftHoldingActions(page, serviceWorker, { auto = false } = {}) {
    await prepare(page, serviceWorker, server.baseUrl);
    await converge(page);
    if (auto) await turnAutoSyncOn(page);
    await installReadyProbe(serviceWorker);
    const tab = await page.context().newPage();
    await tab.goto(siteUrl);
    await page.bringToFront();
    await openSyncedFlowAndRecord(page);
    await waitForFrameReady(serviceWorker, siteUrl);
    await tab.click('#go');
    await expect.poll(() => pendingCount(serviceWorker)).toBeGreaterThan(0);
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Paused');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)');
    expect(await pendingCount(serviceWorker)).toBeGreaterThan(0);
    await editOnServer(server.baseUrl, (payload) => {
      payload.recordings[0].steps.push(
        editedStep(payload.recordings[0].steps[0], 'Edited elsewhere'),
      );
    });
  }

  /** A project of its own on the server, made from "Synced", as another client's push would. */
  async function addProjectOnServer(baseUrl, name) {
    const manifest = await (await fetch(`${baseUrl}/projects`)).json();
    const entry = manifest.find((p) => p.name === 'Synced');
    const payload = await (
      await fetch(`${baseUrl}/projects/${encodeURIComponent(entry.project_id)}`)
    ).json();
    payload.project.project_id = uuidv7();
    payload.project.name = name;
    payload.recordings = [];
    const seed = await fetch(`${baseUrl}/__debug/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([payload]),
    });
    expect(seed.ok).toBe(true);
  }

  const pendingCount = (serviceWorker) =>
    serviceWorker.evaluate(
      async () => (await chrome.storage.local.get('pendingCount')).pendingCount,
    );

  /** Open "Flow" from the list, clear the actions that wait in it, and leave it. */
  async function clearAndLeaveFlow(page) {
    await openSynced(page);
    await page.locator('#view-project [data-action="open"]').click();
    await page.waitForSelector('#view-recording:not(.hidden)');
    await expect(page.locator('#pending-actions-note')).toBeVisible();
    await page.click('#btn-clear-step');
    await expect(page.locator('#pending-action-count')).toHaveText('0');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)');
  }

  const syncedBadge = (page) =>
    page.locator('#view-projects li', { hasText: 'Synced' }).locator('.attention-badge');

  /** Count, in the worker, the cycle ends it announces, whether or not a panel hears them. */
  async function countWorkerCycleEnds(serviceWorker) {
    await serviceWorker.evaluate(() => {
      globalThis.__ends = 0;
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message, ...rest) => {
        if (message?.type === 'SYNC_CYCLE_ENDED') globalThis.__ends += 1;
        return send(message, ...rest);
      };
    });
    return async () => {
      const before = await serviceWorker.evaluate(() => globalThis.__ends);
      return () =>
        expect
          .poll(() => serviceWorker.evaluate(() => globalThis.__ends), { timeout: 15000 })
          .toBeGreaterThan(before);
    };
  }

  // Regression: https://github.com/Arsarneq/docent/issues/1168
  test('regression_1168_a_manual_sync_leaves_it_as_it_was_and_names_it', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leftHoldingActions(panelPage, serviceWorker);
    const before = dialogs.length;

    await syncNow(panelPage);

    const said = dialogs.slice(before);
    expect(said.filter((m) => /halted|paused/i.test(m))).toEqual([]);
    expect(said.at(-1)).toContain('Left out 1 recording.');
    expect(said.at(-1)).toContain('"Flow" in "Synced" had captured actions that were in no step');
    await expect(panelPage.locator('#sync-left-out')).toBeVisible();
    await expect(panelPage.locator('#sync-left-out')).toContainText('"Flow" in "Synced"');
    expect(said.some((m) => /to review/.test(m))).toBe(false);
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    expect(await pendingCount(serviceWorker)).toBeGreaterThan(0);
    await expect(syncedBadge(panelPage)).toHaveCount(0);

    // Opened, cleared and left: the next sync offers it.
    await clearAndLeaveFlow(panelPage);
    await syncNow(panelPage);
    expect(dialogs.at(-1)).toMatch(/1 change to review/);
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    await expect(syncedBadge(panelPage)).toHaveCount(1);
    await expect(panelPage.locator('#sync-left-out')).toBeHidden();
  });

  test('an automatic cycle with the panel closed leaves it as it was', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    await collectDialogs(panelPage);
    const nextEnd = await countWorkerCycleEnds(serviceWorker);
    await leftHoldingActions(panelPage, serviceWorker, { auto: true });
    // Another client adds a project: a cycle that runs, rather than halts,
    // brings it here.
    await addProjectOnServer(server.baseUrl, 'From elsewhere');
    const url = panelPage.url();
    await panelPage.close();

    // The ~60 s backstop, fired now, starts a cycle with no panel open.
    await new Promise((r) => setTimeout(r, DISPATCH_COOLDOWN_MS));
    const ended = await nextEnd();
    await serviceWorker.evaluate(() =>
      chrome.alarms.create('docent-auto-sync-backstop', { when: Date.now() }),
    );
    await ended();

    expect(await storedProjectNames(serviceWorker)).toContain('From elsewhere');
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    expect(await pendingCount(serviceWorker)).toBeGreaterThan(0);

    // A panel opened again shows nothing to review; cleared and left, the
    // recording's change is offered by the cycle the leaving starts.
    const page = await context.newPage();
    await collectDialogs(page);
    await page.goto(url);
    await page.waitForSelector('#view-projects:not(.hidden)');
    await expect(syncedBadge(page)).toHaveCount(0);
    await expect(page.locator('#sync-left-out')).toBeVisible();
    await expect(page.locator('#sync-left-out')).toContainText(
      '"Flow" in "Synced" had captured actions that were in no step',
    );
    await new Promise((r) => setTimeout(r, DISPATCH_COOLDOWN_MS));
    const offered = await nextEnd();
    await clearAndLeaveFlow(page);
    await offered();
    await expect(syncedBadge(page)).toHaveCount(1);
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual(['Before the sync']);
    await page.close();
  });
});

// Regression: https://github.com/Arsarneq/docent/issues/1174. The end of a sync,
// also one another panel asked for, draws the open project again.
test.describe('regression_1174: metadata being typed when a sync ends', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  /** Run a sync `panel` asks for to its end, `typing` staying the page in front. */
  async function syncInOtherPanel(panel, typing) {
    const ended = await nextCycleEnd(typing);
    await panel.locator('#btn-sync').dispatchEvent('click');
    await ended();
    await expect(panel.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });
  }

  test('regression_1174_a_metadata_row_being_typed_stays_when_a_sync_ends', async ({
    context,
    panelPage,
    serviceWorker,
  }) => {
    collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl);
    await converge(panelPage);

    const typing = await context.newPage();
    await typing.goto(panelPage.url());
    await typing.waitForSelector('#view-projects:not(.hidden)');
    await openSynced(typing);
    const addRow = async (page, row) => {
      await page.click('#btn-add-project-metadata');
      await page.locator('#project-metadata-list .metadata-key').nth(row).click();
    };
    const stored = () =>
      serviceWorker.evaluate(
        async () =>
          (await chrome.storage.local.get('projects')).projects.find((p) => p.name === 'Synced')
            .metadata,
      );
    await typing.click('#project-metadata-section summary');
    await addRow(typing, 0);
    await typing.keyboard.type('en');

    // The other panel gives the project metadata of its own, and syncs.
    await openSynced(panelPage);
    await panelPage.click('#project-metadata-section summary');
    await addRow(panelPage, 0);
    await panelPage.keyboard.type('team');
    await panelPage.keyboard.press('Tab');
    await expect.poll(stored).toEqual({ team: '' });
    await panelPage.keyboard.type('a');
    await panelPage.keyboard.press('Tab');
    await expect.poll(stored).toEqual({ team: 'a' });
    await panelPage.click('#bc-projects');
    await typing.bringToFront();
    await syncInOtherPanel(panelPage, typing);

    const rows = typing.locator('#project-metadata-list .metadata-row');
    await expect(rows).toHaveCount(1);
    await expect(rows.locator('.metadata-key')).toHaveValue('en');
    await expect(rows.locator('.metadata-key')).toBeFocused();

    // The typing goes on where it was. Leaving the list saves it beside what
    // the other panel saved, and the list then shows both.
    await typing.keyboard.type('v');
    await typing.keyboard.press('Tab');
    await typing.keyboard.type('staging');
    await typing.keyboard.press('Tab');
    await typing.keyboard.press('Tab');
    await expect(typing.locator('#btn-add-project-metadata')).toBeFocused();
    await expect.poll(stored).toEqual({ team: 'a', env: 'staging' });
    await expect(rows).toHaveCount(2);
    await typing.close();
  });

  // The panel takes the project as it was before the save, and the save then
  // reaches the worker: the next save builds on both.
  test('a metadata save that a sync overtakes is kept by the next one', async ({
    panelPage,
    serviceWorker,
  }) => {
    collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl);
    await converge(panelPage);
    await openSynced(panelPage);
    await panelPage.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      const released = new Promise((resolve) => (window.__releaseSave = resolve));
      chrome.runtime.sendMessage = async (message) => {
        if (message?.type === 'PROJECT_SET_METADATA') await released;
        return send(message);
      };
    });
    const keys = panelPage.locator('#project-metadata-list .metadata-key');
    await panelPage.click('#project-metadata-section summary');
    await panelPage.click('#btn-add-project-metadata');
    await keys.first().click();
    await panelPage.keyboard.type('env');
    await panelPage.keyboard.press('Tab');
    await panelPage.evaluate(() => document.activeElement.blur());
    await syncInOtherPanel(panelPage, panelPage);
    await panelPage.evaluate(() => window.__releaseSave());

    await panelPage.click('#btn-add-project-metadata');
    await keys.nth(1).click();
    await panelPage.keyboard.type('team');
    await panelPage.keyboard.press('Tab');
    await expect
      .poll(() =>
        serviceWorker.evaluate(
          async () =>
            (await chrome.storage.local.get('projects')).projects.find((p) => p.name === 'Synced')
              .metadata,
        ),
      )
      .toEqual({ env: '', team: '' });
  });

  for (const [selector, open] of [
    ['#new-project-name', (page) => page.click('#btn-new-project')],
    [
      '#new-recording-name',
      async (page) => {
        await openSynced(page);
        await page.click('#btn-new-recording');
      },
    ],
    [
      '#narration-input',
      async (page) => {
        await openSynced(page);
        await page.locator('#view-project [data-action="open"]').click();
      },
    ],
    ['#settings-endpoint-url', (page) => page.click('#btn-settings')],
    ['#settings-sync-api-key', (page) => page.click('#btn-settings')],
  ]) {
    test(`text being typed in ${selector} stays when a sync ends`, async ({
      context,
      panelPage,
      serviceWorker,
    }) => {
      collectDialogs(panelPage);
      await prepare(panelPage, serviceWorker, server.baseUrl);
      await converge(panelPage);
      const typing = await context.newPage();
      await typing.goto(panelPage.url());
      await typing.waitForSelector('#view-projects:not(.hidden)');
      await open(typing);
      await typing.click(selector);
      await typing.keyboard.type('half ty');
      await syncInOtherPanel(panelPage, typing);
      await typing.keyboard.type('ped');
      await expect(typing.locator(selector)).toHaveValue('half typed');
      await typing.close();
    });
  }
});

// Regression: #977 — the review of a project's name and metadata, for a project
// held here, says that accepting it leaves the recordings as they are. The panel
// asks the worker for the projects held here before it draws the review; without
// them the view would summarize the incoming project as one not held here.
test.describe('regression_977: the review of a project held here', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  test('regression_977_the_review_of_a_project_rename_says_the_recordings_are_not_changed', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl);
    await converge(panelPage);
    await editOnServer(server.baseUrl, (payload) => {
      payload.project.name = 'Synced renamed';
    });
    await syncNow(panelPage);
    expect(dialogs.at(-1)).toMatch(/1 change to review/);

    await panelPage
      .locator('#view-projects li', { hasText: 'Synced' })
      .locator('.attention-badge')
      .click();

    const workflow = panelPage.locator('#view-sync-workflow');
    await expect(workflow).toBeVisible();
    await expect(workflow.locator('.sync-unit-name')).toHaveText('Synced renamed');
    await expect(workflow).toContainText(
      "Accepting changes the project's name and metadata. Your recordings are not changed; each keeps its own badge.",
    );
    await expect(workflow).not.toContainText(/\d+ recordings?\b/);
  });

  test('regression_1171_a_review_takes_focus_keeps_it_over_a_sync_and_gives_it_back', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs);
    const workflow = await openSyncedReview(panelPage);
    await expect(panelPage.locator('#btn-sync-workflow-back')).toBeFocused();
    const decline = workflow.locator('[data-action="decline-review"]');
    await decline.focus();
    const before = await decline.elementHandle();
    // The notice the worker sends every panel when a cycle ends.
    await serviceWorker.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'SYNC_CYCLE_ENDED', cycle: 'automatic' }).catch(() => {}),
    );
    await expect.poll(() => before.evaluate((el) => el.isConnected)).toBe(false);
    await expect(decline).toBeFocused();
    await panelPage.click('#btn-sync-workflow-back');
    await expect(panelPage.locator('#view-project .attention-badge').first()).toBeFocused();
  });

  /**
   * Hold, in the panel, the worker's answer to the first PROJECTS_GET_ALL the
   * panel asks while the review view shows: the one a redraw of the view waits
   * on. Returns when it is asked and the release.
   */
  async function holdProjectsAnswerUnderTheReview(page) {
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let release;
      window.__projectsAnswer = { asked: false, released: new Promise((r) => (release = r)) };
      window.__releaseProjectsAnswer = () => release();
      chrome.runtime.sendMessage = (message, ...rest) => {
        const reviewShows = !document
          .getElementById('view-sync-workflow')
          .classList.contains('hidden');
        if (message?.type !== 'PROJECTS_GET_ALL' || window.__projectsAnswer.asked || !reviewShows) {
          return send(message, ...rest);
        }
        window.__projectsAnswer.asked = true;
        const answer = send(message, ...rest);
        window.__projectsAnswer.delivered = window.__projectsAnswer.released.then(() => answer);
        return window.__projectsAnswer.delivered;
      };
    });
    return {
      asked: () =>
        expect
          .poll(() => page.evaluate(() => window.__projectsAnswer.asked), { timeout: 15000 })
          .toBe(true),
      // Released, and a task later, by when the panel has drawn what waited on it.
      release: () =>
        page.evaluate(async () => {
          window.__releaseProjectsAnswer();
          await window.__projectsAnswer.delivered;
          await new Promise((r) => setTimeout(r, 0));
        }),
    };
  }

  test('regression_977_back_while_a_redraw_of_the_review_waits_on_the_worker_keeps_the_list', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await prepare(panelPage, serviceWorker, server.baseUrl);
    await converge(panelPage);
    await editOnServer(server.baseUrl, (payload) => {
      payload.project.name = 'Synced renamed';
    });
    await syncNow(panelPage);
    expect(dialogs.at(-1)).toMatch(/1 change to review/);

    // The next sync is held while the review is open; it leaves the review to
    // decide, so its end redraws the view, which asks the worker again.
    const releaseSync = await startHeldSync(panelPage, server.baseUrl);
    await panelPage
      .locator('#view-projects li', { hasText: 'Synced' })
      .locator('.attention-badge')
      .click();
    const workflow = panelPage.locator('#view-sync-workflow');
    await expect(workflow).toContainText("Accepting changes the project's name and metadata.");

    const answer = await holdProjectsAnswerUnderTheReview(panelPage);
    releaseSync();
    await answer.asked();

    await panelPage.click('#btn-sync-workflow-back');
    await expect(panelPage.locator('#view-projects')).toBeVisible();
    await answer.release();
    await expect(panelPage.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });

    await expect(workflow).toBeHidden();
    await expect(panelPage.locator('#view-projects')).toBeVisible();
  });
});

// Regression: #1180 — a decision put back the version the last sync saw, and
// what was done here since was lost.
test.describe('regression_1180: a decision holds for the version here now', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  /** From the projects list, commit a step in "Flow" and leave it again. */
  async function commitInFlow(page, serviceWorker) {
    await openSyncedFlowAndRecord(page);
    await commitStep(page, serviceWorker, 'Later here');
    await expect(page.locator('#step-count')).toHaveText('2');
    await leaveForList(page, serviceWorker);
  }

  test('regression_1180_a_step_committed_while_a_review_waits_is_shown_and_kept', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs);
    await commitInFlow(panelPage, serviceWorker);

    await openSynced(panelPage);
    await expect(panelPage.locator('#view-project .attention-badge')).toHaveText('Conflict');
    await panelPage.locator('#view-project .attention-badge').click();
    const workflow = panelPage.locator('#view-sync-workflow');
    await expect(workflow.locator('.sync-conflict-side--local')).toContainText('Later here');
    await workflow.locator('button', { hasText: 'Keep your version' }).click();

    await expect(workflow).toBeHidden();
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual([
      'Before the sync',
      'Later here',
    ]);
  });

  test('regression_1180_an_accept_on_a_review_another_panel_made_a_conflict_changes_nothing', async ({
    panelPage,
    serviceWorker,
    context,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs);
    const workflow = await openSyncedReview(panelPage);
    await expect(workflow).toContainText('Review incoming change');

    const second = await context.newPage();
    await second.goto(panelPage.url());
    await second.waitForSelector('#view-projects:not(.hidden)');
    await commitInFlow(second, serviceWorker);
    await second.close();
    await workflow.locator('button', { hasText: 'Accept' }).click();

    await expect(workflow).toContainText('Resolve conflict');
    expect(dialogs.at(-1)).toMatch(/changed while you were deciding/);
    await expect(workflow.locator('.sync-conflict-side--local')).toContainText('Later here');
    expect(await storedNarrations(serviceWorker, 'Synced', 'Flow')).toEqual([
      'Before the sync',
      'Later here',
    ]);
  });

  test('regression_1180_an_item_the_worker_gives_no_projects_for_is_not_shown_from_the_last_sync', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs);
    await openSynced(panelPage);
    await loseTheProjectsAnswer(panelPage);

    await panelPage.locator('#view-project .attention-badge').click();

    await expect.poll(() => dialogs.at(-1)).toBe('Loading the item failed: no answer');
    await expect(panelPage.locator('#view-sync-workflow')).toBeHidden();
    await expect(panelPage.locator('#view-project')).toBeVisible();
  });

  test('regression_1180_the_projects_list_is_shown_without_badges_when_the_worker_gives_no_projects', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs);
    await openSynced(panelPage);
    await loseTheProjectsAnswer(panelPage);

    await panelPage.click('#bc-projects');

    await expect.poll(() => dialogs.at(-1)).toBe('Loading the badges failed: no answer');
    await expect(panelPage.locator('#view-projects li', { hasText: 'Synced' })).toBeVisible();
    await expect(panelPage.locator('#view-projects .attention-badge')).toHaveCount(0);
  });

  test('regression_1180_an_item_that_failed_to_load_on_leaving_settings_opens_at_the_next_back', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await leaveReviewPending(panelPage, serviceWorker, server.baseUrl, dialogs);
    const workflow = await openSyncedReview(panelPage);
    await panelPage.click('#btn-settings');
    await expect(workflow).toBeHidden();
    const giveProjects = await loseTheProjectsAnswer(panelPage);
    await panelPage.click('#btn-settings-back');
    await expect.poll(() => dialogs.at(-1)).toBe('Loading the item failed: no answer');
    await giveProjects();

    await panelPage.click('#btn-settings-back');

    await expect(workflow).toBeVisible();
    await expect(workflow).toContainText('Review incoming change');
  });
});
