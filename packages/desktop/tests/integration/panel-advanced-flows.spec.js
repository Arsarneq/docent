/**
 * Desktop Panel — Advanced Flow Tests
 *
 * Tests dispatch send with mocked fetch, sync flow, a sync that ends while a
 * recording or a re-record is open, a rename or a reorder made while a sync
 * runs, inline rename,
 * recording selector (multi-recording dispatch), re-record cancel, project and
 * recording creation by the Enter key, and cancelling the new-project and
 * new-recording forms.
 * These target the remaining uncovered paths in panel.js.
 */

import { test, expect } from './coverage-fixture.js';
import {
  createProject,
  fireCaptureActions,
  installTauriMockServer,
  invokesOf,
  openPanel,
  seedRecordedStep,
  SUBMIT_CLICK,
} from './tauri-mock-fixture.js';
import { resolveActiveSteps } from '../../../shared/lib/session.js';
import {
  onPanelDialog,
  oncePanelDialog,
} from '../../../shared/tests/support/panel-dialog-events.js';

const server = installTauriMockServer();

// Helper: set up a project with endpoint configured and a committed step
async function setupDispatchReady(page) {
  await openPanel(page, server);

  // Configure endpoint
  await page.click('#btn-settings');
  await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
  await page.fill('#settings-endpoint-url', 'https://api.example.com/dispatch');
  await page.fill('#settings-api-key', 'test-key');
  await page.click('#btn-settings-dispatch-save');
  await page.waitForTimeout(200);
  await page.click('#btn-settings-back');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

  await seedRecordedStep(page, {
    project: 'Dispatch Project',
    recording: 'Flow A',
    actions: [SUBMIT_CLICK],
    narration: 'Click submit',
  });
}

test.describe('Desktop Panel — Dispatch Send', () => {
  test('successful dispatch shows success result view', async ({ page }) => {
    await setupDispatchReady(page);

    // Mock fetch to succeed — but only for the dispatch endpoint. The schema
    // fetch (../shared/session.schema.json, used to build the docent_format
    // stamp) must still hit the real served file, so let it pass through.
    await page.evaluate(() => {
      window._originalFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('session.schema.json')) {
          return window._originalFetch(url, opts);
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true }),
        };
      };
    });

    // Navigate to project and dispatch
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-dispatch-project');
    await page.waitForSelector('#view-dispatch-confirm:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-confirm-send');
    await page.waitForSelector('#view-dispatch-result:not(.hidden)', { timeout: 10000 });

    await expect(page.locator('#result-title')).toHaveText('Sent');
    await expect(page.locator('#result-message')).toContainText('Successfully dispatched');

    // Back button returns to project
    await page.click('#btn-result-back');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
  });

  test('failed dispatch shows error result view', async ({ page }) => {
    await setupDispatchReady(page);

    // Mock fetch to fail — but only for the dispatch endpoint; let the schema
    // fetch (used to build the docent_format stamp) pass through to the real file.
    await page.evaluate(() => {
      window._originalFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('session.schema.json')) {
          return window._originalFetch(url, opts);
        }
        return {
          ok: false,
          status: 500,
          text: async () => 'Internal Server Error',
        };
      };
    });

    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-dispatch-project');
    await page.waitForSelector('#view-dispatch-confirm:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-confirm-send');
    await page.waitForSelector('#view-dispatch-result:not(.hidden)', { timeout: 10000 });

    await expect(page.locator('#result-title')).toHaveText('Error');
    await expect(page.locator('#result-message')).toContainText('500');
  });
});

/**
 * Open Settings, set the sync endpoint and the auto-accept toggles named in
 * `autoAccept` ('updates', 'deletions'), and come back to the projects list.
 */
async function configureSync(page, { autoAccept = [] } = {}) {
  await page.click('#btn-settings');
  await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
  await page.fill('#settings-sync-url', 'https://sync.example.com');
  await page.fill('#settings-sync-api-key', 'sync-key');
  await page.click('#btn-settings-sync-save');
  await expect(page.locator('#btn-sync')).toBeEnabled();
  for (const toggle of autoAccept) await page.check(`#toggle-auto-accept-${toggle}`);
  await page.click('#btn-settings-back');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
}

/**
 * A sync server held in the page. It keeps what the panel pushes and serves it
 * back on the next pull, so a project pushed and pulled again has a baseline;
 * `stored` is that copy, which a spec edits to stand for another client's
 * change. `hold()` makes the next sync wait at its first request, and
 * `hold('push')` at its first push, until `release()`, as when the network is
 * slow and the person moves on meanwhile; `reached` turns true once the held
 * request has arrived.
 */
async function installSyncServer(page) {
  await page.evaluate(() => {
    const original = window.fetch;
    const stored = new Map();
    const reply = (body, status = 200) => ({
      ok: status < 400,
      status,
      json: async () => body,
    });
    let gate = null;
    let gateAt = 'first';
    let open = null;
    window.__syncServer = {
      stored,
      reached: false,
      hold(at = 'first') {
        gateAt = at;
        window.__syncServer.reached = false;
        gate = new Promise((resolve) => {
          open = resolve;
        });
      },
      release() {
        gate = null;
        open();
      },
    };
    window.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('session.schema.json'))
        return original(url, opts);
      const method = opts?.method ?? 'GET';
      if (gate && (gateAt === 'first' || method === 'PUT')) {
        window.__syncServer.reached = true;
        await gate;
      }
      const id = url.match(/\/projects\/([^/?]+)$/)?.[1];
      if (id && method === 'PUT') {
        stored.set(decodeURIComponent(id), JSON.parse(opts.body));
        return reply({});
      }
      if (id) return stored.has(id) ? reply(stored.get(id)) : reply({}, 404);
      if (/\/projects$/.test(url))
        return reply(
          [...stored.values()].map((p) => ({
            project_id: p.project.project_id,
            name: p.project.name,
            last_modified: '2026-01-01T00:00:00.000Z',
          })),
        );
      return reply({});
    };
  });
  /** Click Sync and accept the dialogs it brings, resolving with their messages once it ends. */
  const run = async (whileHeld, at = 'first') => {
    const messages = [];
    let listening = true;
    const onDialog = (dialog) => {
      // A rename's box is answered by whoever opened it, and a test can hold a
      // question back to answer it itself.
      if (!listening || dialog.type() === 'prompt') return;
      if (page.heldQuestion?.test(dialog.message())) return;
      messages.push(dialog.message());
      // The notice stays: a person typing does not leave the field to dismiss it.
      if (dialog.type() !== 'notice') dialog.accept();
    };
    // An earlier sync's notice is gone, so this one's is told anew.
    await page.evaluate(() => document.getElementById('panel-notice').classList.add('hidden'));
    await onPanelDialog(page, onDialog);
    if (whileHeld) await page.evaluate((a) => window.__syncServer.hold(a), at);
    await page.click('#btn-sync');
    if (whileHeld) {
      await expect(page.locator('#btn-sync')).toHaveText('Syncing…');
      await page.waitForFunction(() => window.__syncServer.reached);
      await whileHeld();
      await page.evaluate(() => window.__syncServer.release());
    }
    await expect(page.locator('#btn-sync')).toHaveText('Sync');
    await expect.poll(() => messages.length).toBeGreaterThan(0);
    // A second message waits behind the first and opens once the first has
    // closed; all are answered before this ends.
    await page.waitForTimeout(100);
    await expect(page.locator('#panel-dialog')).toBeHidden();
    listening = false;
    return messages;
  };
  return {
    /** One sync that runs to its end. */
    sync: () => run(null),
    /**
     * One sync held at its first request (or, with `at` 'push', at its first
     * push) while `meanwhile` runs, then let through.
     */
    syncWhile: (meanwhile, at) => run(meanwhile, at),
    /**
     * Change the server's copy of every project: `edit(stored, arg)` runs in
     * the page, handed the stored map and `arg` as data.
     */
    edit: async (edit, arg) => {
      const stored = await page.evaluateHandle(() => window.__syncServer.stored);
      try {
        await stored.evaluate(edit, arg);
      } finally {
        await stored.dispose();
      }
    },
  };
}

test.describe('Desktop Panel — Sync Flow', () => {
  test('sync button triggers sync and shows summary', async ({ page }) => {
    await openPanel(page, server);
    await configureSync(page);

    // Mock fetch for sync (push succeeds, pull returns empty manifest)
    await page.evaluate(() => {
      window.fetch = async (url, opts) => {
        if (opts && opts.method === 'PUT') return { ok: true, status: 200, json: async () => ({}) };
        if (url.endsWith('/projects') && (!opts || opts.method === 'GET'))
          return { ok: true, status: 200, json: async () => [] };
        return { ok: true, status: 200, json: async () => ({}) };
      };
    });

    // Sync button should be enabled
    await expect(page.locator('#btn-sync')).toBeEnabled();

    // Accept the alert that shows sync summary
    await onPanelDialog(page, (dialog) => dialog.accept());
    await page.click('#btn-sync');
    await page.waitForTimeout(1000);

    // Button should return to "Sync" text (not "Syncing…")
    await expect(page.locator('#btn-sync')).toHaveText('Sync');
  });
});

/**
 * Configure a sync endpoint, then stub the transport so every sync request
 * waits until `release` is called: the sync started on the projects list is
 * still running while the person opens a recording, as when the network is slow.
 */
async function holdSync(page) {
  await configureSync(page);
  await page.evaluate(() => {
    const held = new Promise((resolve) => {
      window.__releaseSync = resolve;
    });
    window.fetch = async (url, opts) => {
      await held;
      if (url.endsWith('/projects') && (!opts || opts.method === 'GET'))
        return { ok: true, status: 200, json: async () => [] };
      return { ok: true, status: 200, json: async () => ({}) };
    };
  });
  return {
    async start() {
      await page.click('#btn-sync');
      await expect(page.locator('#btn-sync')).toHaveText('Syncing…');
    },
    /** Let the sync end, and accept its summary. */
    async release() {
      let shown;
      const summary = new Promise((resolve) => (shown = resolve));
      await oncePanelDialog(page, shown);
      await page.evaluate(() => window.__releaseSync());
      await (await summary).accept();
      await expect(page.locator('#btn-sync')).toHaveText('Sync');
    },
  };
}

/** Open project `project` and, when named, its recording `recording`. */
/**
 * Hold a sync at its first request, ask a delete question with `ask`, let the
 * sync bring the server's `edit` while the question is up, then answer Delete
 * and expect `refusal`.
 */
async function answerAfterSync(page, edit, ask, refusal) {
  const syncServer = await syncedProject(page, ['deletions']);
  await syncServer.edit(edit);
  await page.evaluate(() => window.__syncServer.hold('first'));
  await page.click('#btn-sync');
  await page.waitForFunction(() => window.__syncServer.reached);
  await ask();
  await expect(page.locator('#panel-dialog')).toBeVisible();
  await page.evaluate(() => window.__syncServer.release());
  await expect(page.locator('#btn-sync')).toHaveText('Sync');
  const told = [];
  await onPanelDialog(page, (dialog) => {
    if (dialog.type() !== 'alert') return;
    told.push(dialog.message());
    dialog.accept();
  });
  await page.click('#panel-dialog-ok');
  await expect.poll(() => told).toContain(refusal);
}

async function openFromList(page, project, recording) {
  await page
    .locator('#project-list li', { hasText: project })
    .locator('[data-action="open"]')
    .click();
  await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
  if (recording) {
    await page
      .locator('#recording-list li', { hasText: recording })
      .locator('[data-action="open"]')
      .click();
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });
  }
}

/**
 * The active narrations of recording `recording` of project `project` in the
 * saved blob, or null when the blob holds no such recording.
 */
async function savedNarrations(page, project, recording) {
  const saved = await page.evaluate(() => JSON.parse(window.__TAURI__._getSavedState()));
  const steps = saved.projects
    .find((p) => p.name === project)
    ?.recordings.find((r) => r.name === recording)?.steps;
  return steps ? steps.map((s) => s.narration) : null;
}

/** A click the schema accepts in full, so a project holding it passes a pull's check. */
const PULLABLE_CLICK = Object.freeze({ ...SUBMIT_CLICK, x: 10, y: 20 });

/** Commit one step with `narration` in the open recording, capturing again first if paused. */
async function commitStep(page, narration) {
  if (!(await page.locator('#recording-badge').textContent()).includes('Recording')) {
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toContainText('Recording');
  }
  const steps = page.locator('.step-item');
  const before = await steps.count();
  await fireCaptureActions(page, [{ ...PULLABLE_CLICK, timestamp: Date.now() }]);
  await page.fill('#narration-input', narration);
  await expect(page.locator('#btn-commit-step')).toBeEnabled();
  await page.click('#btn-commit-step');
  await expect(steps).toHaveCount(before + 1);
}

// Regression: #879 — a sync that ended while a recording was open showed the
// projects list, which left that recording (and ended a re-record) without
// stopping its capture. A sync that ends leaves the view the person is in.
test.describe('Desktop Panel — A sync that ends leaves the view alone', () => {
  test('regression_879_sync_end_keeps_rerecord_and_its_capture', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'R',
      actions: [SUBMIT_CLICK],
      narration: 'a1',
    });
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    const sync = await holdSync(page);
    await sync.start();

    await openFromList(page, 'P', 'R');
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    const stops = (await invokesOf(page, 'stop_capture')).length;

    await sync.release();

    await expect(page.locator('#view-recording')).toBeVisible();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    expect(await invokesOf(page, 'stop_capture')).toHaveLength(stops);

    await fireCaptureActions(page, [{ ...SUBMIT_CLICK, timestamp: Date.now() }]);
    await page.fill('#narration-input', 'a2');
    await expect(page.locator('#btn-commit-step')).toBeEnabled();
    await page.click('#btn-commit-step');
    await expect(page.locator('#rerecord-banner')).toBeHidden();
    await expect.poll(() => savedNarrations(page, 'P', 'R')).toContain('a2');
  });

  test('regression_879_sync_end_keeps_plain_recording_and_its_capture', async ({ page }) => {
    await openPanel(page, server);
    await createProject(page, 'P');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    const sync = await holdSync(page);
    await sync.start();

    await openFromList(page, 'P');
    await seedRecordedStep(page, { project: null, recording: 'R', actions: null, narration: null });
    await expect(page.locator('#recording-badge')).toContainText('Recording');
    const stops = (await invokesOf(page, 'stop_capture')).length;

    await sync.release();

    await expect(page.locator('#view-recording')).toBeVisible();
    await expect(page.locator('#recording-badge')).toContainText('Recording');
    expect(await invokesOf(page, 'stop_capture')).toHaveLength(stops);

    await commitStep(page, 'b1');
    await expect.poll(() => savedNarrations(page, 'P', 'R')).toEqual(['b1']);
  });
});

/**
 * Project P with recording R and one committed step, pushed and pulled back so
 * it has a baseline, with the auto-accept toggles in `autoAccept` on; ends on
 * the projects list with capture stopped.
 */
async function syncedProject(page, autoAccept) {
  await openPanel(page, server);
  await seedRecordedStep(page, {
    project: 'P',
    recording: 'R',
    actions: [PULLABLE_CLICK],
    narration: 'a1',
  });
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
  await configureSync(page, { autoAccept });
  const syncServer = await installSyncServer(page);
  await syncServer.sync(); // pushes P
  await syncServer.sync(); // pulls P back: agreed, so a baseline
  return syncServer;
}

// Regression: #879 — once a sync that ends no longer leaves the view, what the
// view shows can be gone (the merge applied the server's deletion of its
// project) or replaced (the merge applied the server's update of its
// recording). The panel looks up again what it shows: gone, it is left as
// leaving does and the person is told; replaced, the panel shows and records
// into the saved copy.
test.describe('Desktop Panel — A sync that ends looks up again what the view shows', () => {
  const deleteP = (stored) => stored.clear();

  // A capture started while the pull runs halts the cycle in its reconcile
  // step (sync protocol SP-7), so the sync removes nothing from under it.
  test('regression_879_a_capture_started_while_the_pull_runs_halts_the_cycle', async ({ page }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    await syncServer.edit(deleteP);
    let stops;
    const messages = await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await page.click('#btn-toggle-recording');
      await expect(page.locator('#recording-badge')).toContainText('Recording');
      stops = (await invokesOf(page, 'stop_capture')).length;
    });

    await expect(page.locator('#view-recording')).toBeVisible();
    expect(messages).toContain(
      "Sync paused while you're recording. Stop capture, then sync again.",
    );
    expect(await invokesOf(page, 'stop_capture')).toHaveLength(stops);
    await expect(page.locator('#recording-badge')).toContainText('Recording');
    expect(await savedNarrations(page, 'P', 'R')).toEqual(['a1']);
  });

  // A recording opened while the pull runs is locked in the reconcile step
  // (sync protocol SP-7): the sync leaves it open and as it is, and the next
  // sync, once it is closed, applies the server's deletion.
  test('regression_879_a_recording_opened_while_the_pull_runs_is_not_removed', async ({ page }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    // Another client deleted R and kept P.
    await syncServer.edit((stored) => {
      for (const payload of stored.values()) payload.recordings = [];
    });
    const messages = await syncServer.syncWhile(() => openFromList(page, 'P', 'R'));

    await expect(page.locator('#view-recording')).toBeVisible();
    expect(messages.filter((m) => /removed by the sync/.test(m))).toEqual([]);
    expect(await savedNarrations(page, 'P', 'R')).toEqual(['a1']);

    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.sync();
    await expect.poll(() => savedNarrations(page, 'P', 'R')).toBeNull();
  });

  test('regression_879_sync_end_closes_an_open_resolution_item_whose_project_it_removed', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    // Another client renamed R: held for the person's review.
    await syncServer.edit((stored) => {
      for (const p of stored.values()) p.recordings[0].name = 'Renamed';
    });
    await syncServer.sync();
    // It then deleted P while the person has the review open.
    await syncServer.edit(deleteP);
    const messages = await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await page.locator('#recording-list [data-action="open-workflow"]').first().click();
      await expect(page.locator('#view-sync-workflow')).toBeVisible();
    });

    await expect(page.locator('#view-projects')).toBeVisible();
    await expect(page.locator('#view-sync-workflow')).toBeHidden();
    // One notice of its own, naming what is gone, beside the summary.
    expect(messages.filter((m) => /removed by the sync|nothing to resolve/.test(m))).toEqual([
      'Project "P" was removed by the sync.',
    ]);
  });

  test('regression_879_sync_end_leaves_a_project_detail_it_removed', async ({ page }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    await syncServer.edit(deleteP);
    const messages = await syncServer.syncWhile(() => openFromList(page, 'P'));

    await expect(page.locator('#view-projects')).toBeVisible();
    expect(messages.some((m) => /"P" .*removed/.test(m))).toBe(true);
  });

  test('regression_879_sync_end_leaves_a_new_recording_form_whose_project_it_removed', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    await syncServer.edit(deleteP);
    const messages = await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await page.click('#btn-new-recording');
      await page.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
    });

    await expect(page.locator('#view-projects')).toBeVisible();
    expect(messages.some((m) => /"P" .*removed/.test(m))).toBe(true);
  });

  test('regression_879_sync_end_redraws_an_open_resolution_item', async ({ page }) => {
    const syncServer = await syncedProject(page, []);
    const rename = (stored, name) => {
      for (const p of stored.values()) p.recordings[0].name = name;
    };
    // Another client renamed R: held for the person's review.
    await syncServer.edit(rename, 'Renamed once');
    await syncServer.sync();
    await openFromList(page, 'P');
    // It renames R again while the person has the review open.
    await syncServer.edit(rename, 'Renamed twice');
    await page.click('#bc-projects');
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await page.locator('#recording-list [data-action="open-workflow"]').first().click();
      await expect(page.locator('#view-sync-workflow')).toContainText('Renamed once');
    });

    await expect(page.locator('#view-sync-workflow')).toBeVisible();
    await expect(page.locator('#view-sync-workflow')).toContainText('Renamed twice');
  });

  // Settings is reached from the resolution view; a sync that ends while
  // Settings covers the item is shown when the person goes back to it.
  test('regression_noissue_a_resolution_item_covered_by_settings_shows_the_sync_that_ended', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    const rename = (stored, name) => {
      for (const p of stored.values()) p.recordings[0].name = name;
    };
    await syncServer.edit(rename, 'Renamed once');
    await syncServer.sync();
    await syncServer.edit(rename, 'Renamed twice');
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await page.locator('#recording-list [data-action="open-workflow"]').first().click();
      await expect(page.locator('#view-sync-workflow')).toContainText('Renamed once');
      await page.click('#btn-settings');
      await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    });

    await page.click('#btn-settings-back');
    await expect(page.locator('#view-sync-workflow')).toBeVisible();
    await expect(page.locator('#view-sync-workflow')).toContainText('Renamed twice');
  });

  test('regression_noissue_a_resolution_item_settled_while_settings_covers_it_is_left_with_a_notice', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    const rename = (stored, name) => {
      for (const p of stored.values()) p.recordings[0].name = name;
    };
    await syncServer.edit(rename, 'Renamed once');
    await syncServer.sync();
    // The other client takes its rename back, so nothing is left to review.
    await syncServer.edit(rename, 'R');
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await page.locator('#recording-list [data-action="open-workflow"]').first().click();
      await expect(page.locator('#view-sync-workflow')).toContainText('Renamed once');
      await page.click('#btn-settings');
      await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    });

    const notices = [];
    await onPanelDialog(page, (dialog) => {
      notices.push(dialog.message());
      dialog.accept();
    });
    await page.click('#btn-settings-back');
    await expect(page.locator('#view-project')).toBeVisible();
    await expect.poll(() => notices).toEqual(['The sync left nothing to resolve for "R".']);
    await expect(page.locator('#recording-list [data-action="open-workflow"]')).toHaveCount(0);
  });

  // The desktop hosts a resolution item in the shared resolution view, as the
  // extension does (sync-resolution-ui.md): Back leaves it unresolved for the
  // view it was opened from, and a decision returns there too.
  test('regression_noissue_a_resolution_item_opens_in_the_shared_view_and_back_returns_to_the_project', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.edit((stored) => {
      for (const p of stored.values()) p.recordings[0].name = 'Renamed';
    });
    await syncServer.sync();
    await openFromList(page, 'P');

    const badge = page.locator('#recording-list [data-action="open-workflow"]').first();
    await badge.click();
    await expect(page.locator('#view-sync-workflow')).toBeVisible();
    await expect(page.locator('#view-sync-workflow')).toContainText('Renamed');
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);

    await page.click('#btn-sync-workflow-back');
    await expect(page.locator('#view-project')).toBeVisible();
    await expect(badge).toBeVisible();

    await badge.click();
    await page.locator('#view-sync-workflow button', { hasText: 'Accept' }).click();
    await expect(page.locator('#view-project')).toBeVisible();
    await expect(page.locator('#recording-list [data-action="open-workflow"]')).toHaveCount(0);
  });

  // Another client appended a step to R: a fast-forward the merge adopts.
  const appendServerStep = (stored) => {
    for (const payload of stored.values()) {
      const steps = payload.recordings[0].steps;
      const [first] = steps;
      const bump = (id) => id.slice(0, -1) + (id.endsWith('f') ? 'e' : 'f');
      steps.push({
        ...first,
        uuid: bump(first.uuid),
        logical_id: bump(first.logical_id),
        step_number: 2,
        narration: 'from the server',
      });
    }
  };

  // A recording opened while the pull runs is locked in the reconcile step
  // (sync protocol SP-7): the server's update waits for the next sync, and
  // the person records into the recording they have open.
  test('regression_879_a_recording_opened_while_the_pull_runs_is_not_replaced', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, ['updates']);
    await syncServer.edit(appendServerStep);
    await syncServer.syncWhile(() => openFromList(page, 'P', 'R'));

    await expect(page.locator('#view-recording')).toBeVisible();
    await expect(page.locator('.step-item')).toHaveCount(1);
    await commitStep(page, 'after the sync');
    await expect.poll(() => savedNarrations(page, 'P', 'R')).toEqual(['a1', 'after the sync']);
  });

  // The lock is the recording the panel has open, under another view too.
  test('regression_879_a_recording_open_under_another_view_is_not_replaced', async ({ page }) => {
    const syncServer = await syncedProject(page, ['updates']);
    await syncServer.edit(appendServerStep);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await page.locator('.step-item [data-action="history"]').first().click();
      await page.waitForSelector('#view-history:not(.hidden)', { timeout: 5000 });
    });

    await page.click('#btn-history-back');
    await expect(page.locator('#view-recording')).toBeVisible();
    await expect(page.locator('.step-item')).toHaveCount(1);
    expect(await savedNarrations(page, 'P', 'R')).toEqual(['a1']);
  });

  // The lock is the recording the panel shows when the reconcile step runs: one
  // opened and left for the list while the pull runs is not locked (sync
  // protocol SP-7).
  test('a_recording_opened_and_left_while_the_pull_runs_takes_the_change', async ({ page }) => {
    const syncServer = await syncedProject(page, ['updates']);
    await syncServer.edit(appendServerStep);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await page.click('#bc-projects');
      await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    });

    await expect.poll(() => savedNarrations(page, 'P', 'R')).toEqual(['a1', 'from the server']);
  });
});

/** Another client adds a recording to P, so the merge takes in a new copy of P. */
const addServerRecording = (stored) => {
  for (const payload of stored.values()) {
    const [first] = payload.recordings;
    const bump = (id) => id.slice(0, -1) + (id.endsWith('f') ? 'e' : 'f');
    payload.recordings.push({
      ...first,
      recording_id: bump(first.recording_id),
      name: 'From the server',
    });
  }
};

/** Make recording `name` in the open project and open it. */
async function newRecording(page, name) {
  await page.click('#btn-new-recording');
  await page.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
  await page.fill('#new-recording-name', name);
  await page.click('#btn-new-recording-create');
  await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });
}

/** Commit a step in R, so the next sync pushes P, and come back to the list. */
async function editHere(page) {
  await openFromList(page, 'P', 'R');
  await commitStep(page, 'a2');
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
}

// Regression: #910 — a sync took the person's projects as they stood when it
// started and put its merge in their place when it ended, so work done while
// it ran was lost. The cycle reads the work as it stands in its reconcile
// step and puts the merge in place there (sync protocol SP-6).
test.describe('Desktop Panel — Work done while a sync runs is kept', () => {
  test('regression_910_a_recording_made_while_the_push_is_held_keeps_its_steps', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.edit(addServerRecording);
    await editHere(page);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await newRecording(page, 'R2');
      await commitStep(page, 'c1');
    }, 'push');

    await expect.poll(() => savedNarrations(page, 'P', 'R2')).toEqual(['c1']);
    await expect(page.locator('#view-recording')).toBeVisible();
    await commitStep(page, 'c2');
    await expect.poll(() => savedNarrations(page, 'P', 'R2')).toEqual(['c1', 'c2']);
  });

  // A project open in the project view that the reconcile step removes is
  // left there and then, so nothing made while the push runs goes into a
  // project that is no longer kept.
  test('a_project_view_the_step_removes_is_left_before_the_push_ends', async ({ page }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    await syncServer.edit((stored) => stored.clear());
    // A new project gives the push something to send.
    await createProject(page, 'Q');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    let listWhileHeld;
    let pushHeld;
    const messages = await syncServer.syncWhile(async () => {
      await page
        .locator('#project-list li')
        .filter({ has: page.getByText('P', { exact: true }) })
        .locator('[data-action="open"]')
        .click();
      await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      // The push waits too, so the view can be read between the step and the
      // push's end.
      await page.evaluate(() => {
        const send = window.fetch;
        window.__push = { reached: false };
        const gate = new Promise((resolve) => (window.__push.open = resolve));
        window.fetch = async (url, opts) => {
          if (opts?.method === 'PUT') {
            window.__push.reached = true;
            await gate;
          }
          return send(url, opts);
        };
      });
      pushHeld = (async () => {
        await page.waitForFunction(() => window.__push.reached);
        listWhileHeld = await page.locator('#view-projects').isVisible();
        await page.evaluate(() => window.__push.open());
      })();
    });
    await pushHeld;

    expect(listWhileHeld).toBe(true);
    await expect(page.locator('#view-projects')).toBeVisible();
    expect(messages.filter((m) => /removed by the sync/.test(m))).toEqual([
      'Project "P" was removed by the sync.',
    ]);
  });

  test('regression_910_a_project_made_while_the_push_is_held_is_kept', async ({ page }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.edit(addServerRecording);
    await editHere(page);
    await syncServer.syncWhile(() => createProject(page, 'Q'), 'push');

    const saved = await page.evaluate(() => JSON.parse(window.__TAURI__._getSavedState()));
    expect(saved.projects.map((p) => p.name)).toContain('Q');
  });

  test('regression_910_a_recording_made_while_an_automatic_push_is_held_keeps_its_steps', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const syncServer = await syncedProject(page, []);
    await onPanelDialog(page, (d) => d.accept());
    // The backstop starts the cycle here; a clock the test can move makes its
    // minute pass at once.
    await page.clock.install();
    await page.clock.resume();
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-test-connection');
    await expect(page.locator('#settings-connection-status')).toContainText('Connection OK');
    await page.locator('#toggle-auto-sync').check();
    await expect(page.locator('#settings-auto-sync-status')).toBeVisible();
    await page.click('#btn-settings-back');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    // Let any cycle the enable started end before the server changes.
    await page.waitForTimeout(1000);
    await syncServer.edit(addServerRecording);
    await page.evaluate(() => window.__syncServer.hold('push'));
    // A project made here, which the next cycle pushes; the backstop starts it.
    await createProject(page, 'L');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await page.clock.fastForward(61_000);
    await page.waitForFunction(() => window.__syncServer.reached, null, { timeout: 15000 });

    await page
      .locator('#project-list li')
      .filter({ has: page.getByText('P', { exact: true }) })
      .locator('[data-action="open"]')
      .click();
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await newRecording(page, 'R2');
    await commitStep(page, 'c1');
    await page.evaluate(() => window.__syncServer.release());

    await expect.poll(() => savedNarrations(page, 'P', 'R2'), { timeout: 10000 }).toEqual(['c1']);
    await expect(page.locator('#view-recording')).toBeVisible();
  });

  test('regression_910_a_review_accepted_while_the_push_is_held_stays_accepted', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    // Another client appended a step to R: held for the person's review.
    await syncServer.edit((stored) => {
      for (const payload of stored.values()) {
        const steps = payload.recordings[0].steps;
        const [first] = steps;
        const bump = (id) => id.slice(0, -1) + (id.endsWith('f') ? 'e' : 'f');
        steps.push({
          ...first,
          uuid: bump(first.uuid),
          logical_id: bump(first.logical_id),
          step_number: 2,
          narration: 'from the server',
        });
      }
    });
    await syncServer.sync();
    // A project new here, so the next sync has a push to hold.
    await createProject(page, 'L');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

    await syncServer.syncWhile(async () => {
      await page
        .locator('#project-list li')
        .filter({ has: page.getByText('P', { exact: true }) })
        .locator('[data-action="open"]')
        .click();
      await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await page.locator('#recording-list [data-action="open-workflow"]').first().click();
      await expect(page.locator('#view-sync-workflow')).toBeVisible();
      await page.locator('#view-sync-workflow button', { hasText: 'Accept' }).click();
      await expect.poll(() => savedNarrations(page, 'P', 'R')).toEqual(['a1', 'from the server']);
    }, 'push');

    await expect.poll(() => savedNarrations(page, 'P', 'R')).toEqual(['a1', 'from the server']);
    // The next sync does not send the version from before the decision.
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.sync();
    const pushed = await page.evaluate(() =>
      [...window.__syncServer.stored.values()]
        .find((p) => p.project.name === 'P')
        .recordings[0].steps.map((s) => s.narration),
    );
    expect(pushed).toEqual(['a1', 'from the server']);
  });
});

/** The names of the recordings of `project`, as saved here and as the sync server holds it. */
async function recordingNames(page, project) {
  return page.evaluate((name) => {
    const saved = JSON.parse(window.__TAURI__._getSavedState());
    const here = saved.projects.find((p) => p.name === name);
    const there = [...window.__syncServer.stored.values()].find((p) => p.project.name === name);
    return {
      here: here ? here.recordings.map((r) => r.name) : null,
      server: there ? there.recordings.map((r) => r.name) : null,
    };
  }, project);
}

/**
 * Project P with R (one step) and Spare (no step), both synced with a
 * baseline, and project Q made here and not yet synced, so the next sync has
 * a push to hold. Ends on the projects list.
 */
async function syncedSpare(page) {
  const syncServer = await syncedProject(page, []);
  await openFromList(page, 'P');
  await newRecording(page, 'Spare');
  await page.click('#btn-toggle-recording');
  await expect(page.locator('#recording-badge')).not.toContainText('Recording');
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
  await syncServer.sync(); // pushes Spare
  await syncServer.sync(); // pulls it back: agreed, so a baseline
  await createProject(page, 'Q');
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
  return syncServer;
}

/** Open P and delete its recording `name`, answering the confirmation with OK. */
async function deleteRecordingOf(page, name) {
  await page
    .locator('#project-list li')
    .filter({ has: page.getByText('P', { exact: true }) })
    .locator('[data-action="open"]')
    .click();
  await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
  await page
    .locator('#recording-list li', { hasText: name })
    .locator('[data-action="delete"]')
    .click();
  await expect(page.locator('#recording-list li', { hasText: name })).toHaveCount(0);
}

// A recording deleted while a sync runs stays deleted: deleted while the pull
// runs, the cycle's reconcile step reads the deletion and its push sends it;
// deleted while the push runs, it stays here, out of that push, and the next
// cycle reconciles it as local work and sends it (sync protocol SP-6, SP-10).
test.describe('Desktop Panel — A recording deleted while a sync runs', () => {
  test('a_synced_recording_deleted_while_the_push_is_held_stays_deleted', async ({ page }) => {
    const syncServer = await syncedSpare(page);
    await syncServer.syncWhile(() => deleteRecordingOf(page, 'Spare'), 'push');

    expect((await recordingNames(page, 'P')).here).toEqual(['R']);
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.sync();
    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
    await syncServer.sync();
    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
  });

  // The push held is the one that first sends the recording: the version it
  // sends is kept (SP-10), so the next cycle reads the server's copy as a
  // deletion still to propagate, not as a recording new on the server.
  test('a_recording_deleted_while_the_push_that_first_sends_it_is_held_stays_deleted', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await openFromList(page, 'P');
    await newRecording(page, 'Spare');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).not.toContainText('Recording');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.syncWhile(() => deleteRecordingOf(page, 'Spare'), 'push');

    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R', 'Spare'] });
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.sync();
    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
    await syncServer.sync();
    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
  });

  // The panel's question does not stop the page, so the cycle can end while
  // it is up: answered after the end, the deletion is local work for the next.
  test('a_deletion_asked_while_the_push_runs_and_confirmed_after_it_ends_stays', async ({
    page,
  }) => {
    const syncServer = await syncedSpare(page);
    page.heldQuestion = /^Delete recording/;
    // The summary waits behind the question, so the sync is driven here.
    await page.evaluate(() => window.__syncServer.hold('push'));
    await page.click('#btn-sync');
    await page.waitForFunction(() => window.__syncServer.reached);
    await page
      .locator('#project-list li')
      .filter({ has: page.getByText('P', { exact: true }) })
      .locator('[data-action="open"]')
      .click();
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await page
      .locator('#recording-list li', { hasText: 'Spare' })
      .locator('[data-action="delete"]')
      .click();
    await expect(page.locator('#panel-dialog')).toBeVisible();
    await page.evaluate(() => window.__syncServer.release());
    await expect(page.locator('#btn-sync')).toHaveText('Sync');
    const told = [];
    await onPanelDialog(page, (dialog) => {
      if (dialog.type() !== 'alert') return;
      told.push(dialog.message());
      dialog.accept();
    });
    await page.click('#panel-dialog-ok');
    await expect.poll(() => told.length).toBe(1);
    await expect(page.locator('#recording-list li', { hasText: 'Spare' })).toHaveCount(0);

    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.sync();
    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
    await syncServer.sync();
    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
  });

  test('regression_1171_a_delete_question_a_sync_ends_under_gives_focus_back_to_its_button', async ({
    page,
  }) => {
    await syncedProject(page, []);
    const del = page.locator('#project-list li').first().locator('[data-action="delete"]');
    const before = await del.elementHandle();
    await page.evaluate(() => window.__syncServer.hold('first'));
    await page.click('#btn-sync');
    await page.waitForFunction(() => window.__syncServer.reached);
    await del.click();
    await expect(page.locator('#panel-dialog-cancel')).toBeFocused();
    await page.evaluate(() => window.__syncServer.release());
    // The sync draws the list again under the question.
    await expect.poll(() => before.evaluate((el) => el.isConnected)).toBe(false);
    await expect(page.locator('#panel-dialog-cancel')).toBeFocused();
    await page.keyboard.press('Enter');
    // What the sync did is told next.
    await expect(page.locator('#panel-dialog-ok')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel-dialog')).toBeHidden();
    await expect(del).toBeFocused();
  });

  // A sync can remove what a delete question names while it waits: the answer
  // then deletes nothing and says so.
  test('a_project_a_sync_removed_while_its_delete_question_is_up_is_told', async ({ page }) => {
    await answerAfterSync(
      page,
      (stored) => stored.clear(),
      async () => {
        await page
          .locator('#project-list li')
          .filter({ has: page.getByText('P', { exact: true }) })
          .locator('[data-action="delete"]')
          .click();
      },
      'The project "P" changed while you were deciding, so nothing was deleted.',
    );
    expect(await projectNames(page)).toEqual([]);
  });

  test('a_recording_a_sync_removed_while_its_delete_question_is_up_is_told', async ({ page }) => {
    await answerAfterSync(
      page,
      (stored) => {
        for (const payload of stored.values()) payload.recordings = [];
      },
      async () => {
        await openFromList(page, 'P');
        await page
          .locator('#recording-list li', { hasText: 'R' })
          .locator('[data-action="delete"]')
          .click();
      },
      'The recording "R" changed while you were deciding, so nothing was deleted.',
    );
  });

  test('a_synced_recording_deleted_while_the_pull_is_held_stays_deleted', async ({ page }) => {
    const syncServer = await syncedSpare(page);
    await syncServer.syncWhile(() => deleteRecordingOf(page, 'Spare'));

    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.sync();
    expect(await recordingNames(page, 'P')).toEqual({ here: ['R'], server: ['R'] });
  });
});

/** Delete project `name` from the projects list, answering the confirmation with OK. */
async function deleteProjectFromList(page, name) {
  await page
    .locator('#project-list li')
    .filter({ has: page.getByText(name, { exact: true }) })
    .locator('[data-action="delete"]')
    .click();
  await expect(
    page.locator('#project-list li').filter({ has: page.getByText(name, { exact: true }) }),
  ).toHaveCount(0);
}

/** The names of the projects saved here. */
async function projectNames(page) {
  const saved = await page.evaluate(() => JSON.parse(window.__TAURI__._getSavedState()));
  return saved.projects.map((p) => p.name).sort();
}

// A project deleted here stays on the server, as no request removes one there
// (sync protocol SP-13). The first cycle that reads the deletion settles it and
// leaves the project out here; the server keeps its copy, which the cycle after
// adds back as a project new there (SP-9). That holds whether the project was
// deleted between syncs or while one ran: a deletion made while a push runs is
// read by the next cycle only.
test.describe('Desktop Panel — A project deleted here comes back from the server', () => {
  test('a_project_deleted_between_syncs_is_gone_after_the_next_and_back_after_the_one_after', async ({
    page,
  }) => {
    const syncServer = await syncedSpare(page);
    await syncServer.sync(); // sends Q
    await oncePanelDialog(page, (dialog) => dialog.accept());
    await deleteProjectFromList(page, 'P');

    await syncServer.sync();
    expect(await projectNames(page)).toEqual(['Q']);
    await syncServer.sync();
    expect(await projectNames(page)).toEqual(['P', 'Q']);
  });

  test('a_project_deleted_while_the_push_is_held_is_gone_after_the_next_and_back_after_the_one_after', async ({
    page,
  }) => {
    const syncServer = await syncedSpare(page);
    await syncServer.syncWhile(() => deleteProjectFromList(page, 'P'), 'push');
    expect(await projectNames(page)).toEqual(['Q']);

    await syncServer.sync();
    expect(await projectNames(page)).toEqual(['Q']);
    await syncServer.sync();
    expect(await projectNames(page)).toEqual(['P', 'Q']);
  });
});

// Regression: #948 — accepting the server's deletion of a project saved null in
// its place: the review stayed on screen, the project stayed in the list, its
// deletion here did nothing, and every later sync stopped.
test.describe('Desktop Panel — A project the server deleted, held by its open recording', () => {
  test('regression_948_its_deletion_accepted_after_the_recording_is_left_removes_it_and_syncs_go_on', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await createProject(page, 'Q');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await syncServer.sync(); // sends Q
    await syncServer.sync(); // agrees Q
    // Another client deleted P on the server.
    await syncServer.edit((stored) => {
      for (const [id, payload] of stored) if (payload.project.name === 'P') stored.delete(id);
    });
    await syncServer.syncWhile(async () => {
      await page
        .locator('#project-list li')
        .filter({ has: page.getByText('P', { exact: true }) })
        .locator('[data-action="open"]')
        .click();
      await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await page
        .locator('#recording-list li', { hasText: 'R' })
        .locator('[data-action="open"]')
        .click();
      await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });
    });
    expect(await projectNames(page)).toEqual(['P', 'Q']);

    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    const offered = await syncServer.sync();
    expect(offered.some((m) => /1 change to review/.test(m))).toBe(true);

    const row = page
      .locator('#project-list li')
      .filter({ has: page.getByText('P', { exact: true }) });
    await row.locator('[data-action="open-workflow"]').click();
    await expect(page.locator('#view-sync-workflow')).toBeVisible();
    await page.locator('#view-sync-workflow button', { hasText: 'Accept' }).click();

    await expect(page.locator('#view-sync-workflow')).toBeHidden();
    await expect(row).toHaveCount(0);
    expect(await projectNames(page)).toEqual(['Q']);
    const after = await syncServer.sync();
    expect(after.filter((m) => /Sync failed|Sync stopped/.test(m))).toEqual([]);
    expect(await projectNames(page)).toEqual(['Q']);
  });
});

// Another client edits a step of a recording this client has not changed. The
// change is a review when a pull has confirmed the recording, so it has a
// baseline; it is a conflict while it has none, as after one push and no pull
// that brought it back (sync protocol SP-11, its no-baseline case). The lock of
// a recording open at the reconcile step changes neither.
test.describe('Desktop Panel — A server edit to a recording this client has not changed', () => {
  const editServerStep = (stored) => {
    for (const payload of stored.values()) payload.recordings[0].steps[0].narration = 'changed';
  };
  const openAndLeave = async (page, syncServer) => {
    await syncServer.syncWhile(() => openFromList(page, 'P', 'R'));
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    return syncServer.sync();
  };

  test('is_a_review_once_a_pull_confirmed_the_recording_also_after_a_lock', async ({ page }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.edit(editServerStep);
    const messages = await openAndLeave(page, syncServer);
    expect(messages.some((m) => /1 change to review/.test(m))).toBe(true);
    expect(messages.some((m) => /conflict/.test(m))).toBe(false);
  });

  test('is_a_conflict_while_the_recording_was_only_sent_and_never_pulled_back', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'R',
      actions: [PULLABLE_CLICK],
      narration: 'a1',
    });
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await configureSync(page);
    const syncServer = await installSyncServer(page);
    await syncServer.sync(); // pushes P, and no pull brings it back
    await syncServer.edit(editServerStep);
    const messages = await openAndLeave(page, syncServer);
    expect(messages.some((m) => /1 conflict/.test(m))).toBe(true);
  });
});

// The end of a sync draws the open project again (docent#1174).
test.describe('Desktop Panel — metadata being typed when a sync ends', () => {
  test('regression_1174_a_metadata_row_being_typed_stays_when_a_sync_ends', async ({ page }) => {
    const syncServer = await syncedProject(page, []);
    const rows = page.locator('#project-metadata-list .metadata-row');
    const savedMetadata = () =>
      page.evaluate(
        () =>
          JSON.parse(window.__TAURI__._getSavedState()).projects.find((p) => p.name === 'P')
            .metadata,
      );
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await page.click('#project-metadata-section summary');
      await page.click('#btn-add-project-metadata');
      await rows.locator('.metadata-key').click();
      await page.keyboard.type('env');
      await page.keyboard.press('Tab');
      await page.keyboard.type('staging');
      // A whole number, which the stored map holds ahead of every other key.
      await page.click('#btn-add-project-metadata');
      await rows.nth(1).locator('.metadata-key').click();
      await page.keyboard.type('1174');
      await page.keyboard.press('Tab');
      await page.keyboard.type('half');
    });

    const typing = rows.nth(1).locator('.metadata-value');
    await expect(rows).toHaveCount(2);
    await expect(typing).toHaveValue('half');
    await expect(typing).toBeFocused();

    // The typing goes on where it was, and is saved on leaving the field; the
    // list then follows the stored map.
    await page.keyboard.type(' typed');
    await page.keyboard.press('Tab');
    await expect.poll(savedMetadata).toEqual({ env: 'staging', 1174: 'half typed' });
    await page.keyboard.press('Tab');
    await expect(page.locator('#btn-add-project-metadata')).toBeFocused();
    await expect(rows.first().locator('.metadata-key')).toHaveValue('1174');
    await expect(rows).toHaveCount(2);
  });

  for (const [selector, open] of [
    ['#new-project-name', (page) => page.click('#btn-new-project')],
    [
      '#new-recording-name',
      async (page) => {
        await openFromList(page, 'P');
        await page.click('#btn-new-recording');
      },
    ],
    [
      '#narration-input',
      async (page) => {
        await openFromList(page, 'P', 'R');
      },
    ],
    ['#settings-endpoint-url', (page) => page.click('#btn-settings')],
    ['#settings-sync-api-key', (page) => page.click('#btn-settings')],
  ]) {
    test(`text being typed in ${selector} stays when a sync ends`, async ({ page }) => {
      const syncServer = await syncedProject(page, []);
      await syncServer.syncWhile(async () => {
        await open(page);
        await page.click(selector);
        await page.keyboard.type('half ty');
      });
      await page.keyboard.type('ped');
      await expect(page.locator(selector)).toHaveValue(/half typed$/);
    });
  }
});

// A recording open in the recording view is locked at the reconcile step
// (sync protocol SP-7): a cycle sends it at the version the server holds, so
// steps committed while it is open reach the server with the first sync after
// it is left (SP-13).
test.describe('Desktop Panel — A recording left open is sent once it is left', () => {
  test('steps_committed_in_an_open_recording_reach_the_server_once_it_is_left', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    const serverNarrations = () =>
      page.evaluate(() =>
        [...window.__syncServer.stored.values()]
          .find((p) => p.project.name === 'P')
          .recordings[0].steps.map((s) => s.narration),
      );
    const leave = async () => {
      await page.click('#bc-projects');
      await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    };
    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a2');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).not.toContainText('Recording');
    await leave();

    // Each sync finds R open again at its reconcile step.
    for (let i = 0; i < 2; i++) {
      const said = await syncServer.syncWhile(() => openFromList(page, 'P', 'R'));
      expect(await serverNarrations()).toEqual(['a1']);
      // Regression: https://github.com/Arsarneq/docent/issues/1168
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('Left out 1 recording.');
      expect(said[0]).toContain('"R" in "P" was open');
      await leave();
      await expect(page.locator('#sync-left-out')).toBeVisible();
      await expect(page.locator('#sync-left-out')).toContainText('"R" in "P" was open');
    }
    expect((await syncServer.sync())[0]).not.toMatch(/left out/i);
    expect(await serverNarrations()).toEqual(['a1', 'a2']);
    await expect(page.locator('#sync-left-out')).toBeHidden();
  });

  // Regression: https://github.com/Arsarneq/docent/issues/1176
  test('regression_1176_a_recording_left_with_captured_actions_is_left_out_until_they_are_cleared', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a2');
    await fireCaptureActions(page, [{ ...PULLABLE_CLICK, timestamp: Date.now() }]);
    await expect(page.locator('#pending-action-count')).toHaveText('1');
    const leave = async () => {
      await page.click('#bc-projects');
      await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    };
    await leave();

    const named = '"R" in "P" had captured actions that were in no step';
    expect((await syncServer.sync())[0]).toContain(named);

    await openFromList(page, 'P', 'R');
    await expect(page.locator('#pending-actions-note')).toContainText('1 action captured earlier');
    await oncePanelDialog(page, (d) => d.accept());
    await page.click('#btn-clear-step');
    await expect(page.locator('#pending-action-count')).toHaveText('0');
    await leave();
    expect((await syncServer.sync())[0]).not.toMatch(/left out/i);
    await expect(page.locator('#sync-left-out')).toBeHidden();
  });

  // Regression: https://github.com/Arsarneq/docent/issues/1168
  test('regression_1168_a_recording_with_captured_actions_is_named_until_no_sync_server_is_set', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a2');
    await page.click('#btn-toggle-recording');
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

    // At the reconcile step R is open and paused, holding a captured action.
    const said = await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await page.click('#btn-toggle-recording');
      await expect(page.locator('#recording-badge')).toContainText('Recording');
      await fireCaptureActions(page, [{ ...PULLABLE_CLICK, timestamp: Date.now() }]);
      await expect(page.locator('#pending-action-count')).toHaveText('1');
      await page.click('#btn-toggle-recording');
      await expect(page.locator('#recording-badge')).not.toContainText('Recording');
    });
    const named = '"R" in "P" had captured actions that were in no step';
    expect(said[0]).toContain(named);

    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await expect(page.locator('#sync-left-out')).toBeVisible();
    await expect(page.locator('#sync-left-out')).toContainText(named);

    // With no sync server, no later sync would take it: nothing is said.
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    await page.fill('#settings-sync-url', '');
    await page.click('#btn-settings-sync-save');
    await page.click('#btn-settings-back');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await expect(page.locator('#sync-left-out')).toBeHidden();
  });

  test('steps_committed_in_a_recording_open_across_automatic_cycles_reach_the_server_once_it_is_left', async ({
    page,
  }) => {
    test.setTimeout(60000);
    await syncedProject(page, []);
    const serverNarrations = () =>
      page.evaluate(() =>
        [...window.__syncServer.stored.values()]
          .find((p) => p.project.name === 'P')
          .recordings[0].steps.map((s) => s.narration),
      );
    const gets = () => page.evaluate(() => window.__syncServer.gets ?? 0);
    await page.evaluate(() => {
      const serve = window.fetch;
      window.fetch = async (url, opts) => {
        if (typeof url === 'string' && /\/projects$/.test(url) && (opts?.method ?? 'GET') === 'GET')
          window.__syncServer.gets = (window.__syncServer.gets ?? 0) + 1;
        return serve(url, opts);
      };
    });
    await onPanelDialog(page, (d) => d.accept());
    await page.clock.install();
    await page.clock.resume();
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-test-connection');
    await expect(page.locator('#settings-connection-status')).toContainText('Connection OK');
    await page.locator('#toggle-auto-sync').check();
    await expect(page.locator('#settings-auto-sync-status')).toBeVisible();
    await page.click('#btn-settings-back');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a2');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).not.toContainText('Recording');
    // Two backstop cycles while R stays open.
    for (let i = 0; i < 2; i++) {
      const before = await gets();
      await page.clock.fastForward(61_000);
      await expect.poll(gets, { timeout: 10000 }).toBeGreaterThan(before);
      await page.waitForTimeout(500);
      expect(await serverNarrations()).toEqual(['a1']);
    }

    // Regression: https://github.com/Arsarneq/docent/issues/1168
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await expect(page.locator('#sync-left-out')).toBeVisible();
    await expect(page.locator('#sync-left-out')).toContainText('"R" in "P" was open');
    await page.clock.fastForward(61_000);
    await expect.poll(serverNarrations, { timeout: 10000 }).toEqual(['a1', 'a2']);
    await expect(page.locator('#sync-left-out')).toBeHidden();
  });
});

// Regression: #342 — the panel cleared the data-event hook the Auto-Sync host
// had just registered, so a local data change never started a cycle and only
// the minute backstop did.
test.describe('Desktop Panel — Auto-Sync starts a cycle on a data change', () => {
  test('regression_342_a_project_made_here_starts_a_cycle_that_pushes_it', async ({ page }) => {
    await syncedProject(page, []);
    await onPanelDialog(page, (d) => d.accept());
    // A clock the test moves, so the backstop's minute never passes on its own
    // and the cooldown since the last cycle can be ended at once.
    await page.clock.install();
    await page.clock.resume();
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-test-connection');
    await expect(page.locator('#settings-connection-status')).toContainText('Connection OK');
    await page.locator('#toggle-auto-sync').check();
    await expect(page.locator('#settings-auto-sync-status')).toBeVisible();
    await page.click('#btn-settings-back');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
    await page.clock.fastForward(6_000);

    await createProject(page, 'L');

    await expect
      .poll(
        () =>
          page.evaluate(() => [...window.__syncServer.stored.values()].map((p) => p.project.name)),
        { timeout: 10000 },
      )
      .toContain('L');
  });
});

/** Answer the next prompt with `answer`, then click `selector` to rename. */
async function renameBy(page, selector, answer) {
  await oncePanelDialog(page, (dialog) => dialog.accept(answer));
  await page.click(selector);
  await expect(page.locator(selector)).toHaveText(answer);
}

/** Back to the projects list from any view. */
async function toList(page) {
  await page.click('#bc-projects');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
}

/**
 * What the server and this client hold for the one project and its first
 * recording: the names, and the narrations of the active steps in order.
 */
async function heldBoth(page) {
  return page.evaluate(() => {
    const active = (recording) => {
      const latest = new Map();
      for (const step of recording.steps) {
        const seen = latest.get(step.logical_id);
        if (!seen || step.uuid > seen.uuid) latest.set(step.logical_id, step);
      }
      return [...latest.values()]
        .filter((step) => !step.deleted)
        .sort((a, b) => a.step_number - b.step_number)
        .map((step) => step.narration);
    };
    const describe = (project, recordings) => ({
      project: project.name,
      recording: recordings[0].name,
      steps: active(recordings[0]),
    });
    const saved = JSON.parse(window.__TAURI__._getSavedState()).projects[0];
    const stored = [...window.__syncServer.stored.values()][0];
    return {
      here: describe(saved, saved.recordings),
      server: describe(stored.project, stored.recordings),
    };
  });
}

// A rename or a reorder is work like any other: made while the pull runs, the
// cycle's reconcile step reads it and its push sends it; made while the push
// runs, it is kept here and the next cycle sends it (sync protocol SP-6,
// SP-10).
test.describe('Desktop Panel — A rename or a reorder made while a sync runs', () => {
  test('a_project_renamed_while_the_pull_or_the_push_is_held_reaches_the_server', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await renameBy(page, '#project-title', 'P2');
      await toList(page);
    });
    expect((await heldBoth(page)).server.project).toBe('P2');

    await openFromList(page, 'P2', 'R');
    await commitStep(page, 'a2');
    await toList(page);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P2');
      await renameBy(page, '#project-title', 'P3');
      await toList(page);
    }, 'push');
    expect(await heldBoth(page)).toMatchObject({
      here: { project: 'P3' },
      server: { project: 'P2' },
    });
    await syncServer.sync();
    expect((await heldBoth(page)).server.project).toBe('P3');
  });

  test('a_recording_renamed_while_the_pull_or_the_push_is_held_reaches_the_server', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await renameBy(page, '#recording-title', 'R2');
      await toList(page);
    });
    expect((await heldBoth(page)).server.recording).toBe('R2');

    await openFromList(page, 'P', 'R2');
    await commitStep(page, 'a2');
    await toList(page);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R2');
      await renameBy(page, '#recording-title', 'R3');
      await toList(page);
    }, 'push');
    expect(await heldBoth(page)).toMatchObject({
      here: { recording: 'R3' },
      server: { recording: 'R2' },
    });
    await syncServer.sync();
    expect((await heldBoth(page)).server.recording).toBe('R3');
  });

  test('steps_reordered_while_the_pull_or_the_push_is_held_reach_the_server', async ({ page }) => {
    const syncServer = await syncedProject(page, []);
    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a2');
    await toList(page);
    await syncServer.sync();
    await syncServer.sync();
    const moveSecondUp = async () => {
      await openFromList(page, 'P', 'R');
      await page.focus('.step-item:nth-child(2) .step-narration');
      await page.keyboard.press('Alt+ArrowUp');
      await expect(page.locator('.step-item:nth-child(1) .step-narration')).toBeFocused();
      await toList(page);
    };

    await syncServer.syncWhile(moveSecondUp);
    expect((await heldBoth(page)).server.steps).toEqual(['a2', 'a1']);

    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a3');
    await toList(page);
    await syncServer.syncWhile(moveSecondUp, 'push');
    expect(await heldBoth(page)).toMatchObject({
      here: { steps: ['a1', 'a2', 'a3'] },
      server: { steps: ['a2', 'a1', 'a3'] },
    });
    await syncServer.sync();
    expect((await heldBoth(page)).server.steps).toEqual(['a1', 'a2', 'a3']);
  });
});

test.describe('Desktop Panel — Inline Rename', () => {
  test('rename project via prompt dialog', async ({ page }) => {
    await openPanel(page, server);

    await createProject(page, 'Original Name');

    // Handle the prompt dialog
    await onPanelDialog(page, async (dialog) => {
      if (dialog.type() === 'prompt') {
        await dialog.accept('Renamed Project');
      }
    });

    await page.click('#project-title');
    await page.waitForTimeout(300);

    await expect(page.locator('#project-title')).toHaveText('Renamed Project');
  });

  test('rename recording via prompt dialog', async ({ page }) => {
    await openPanel(page, server);

    await seedRecordedStep(page, {
      project: 'P',
      recording: 'Original Rec',
      actions: null,
      narration: null,
    });

    await onPanelDialog(page, async (dialog) => {
      if (dialog.type() === 'prompt') {
        await dialog.accept('Renamed Recording');
      }
    });

    await page.click('#recording-title');
    await page.waitForTimeout(300);

    await expect(page.locator('#recording-title')).toHaveText('Renamed Recording');
  });
});

test.describe('Desktop Panel — Recording Selector', () => {
  test('multiple recordings show selector view', async ({ page }) => {
    await openPanel(page, server);

    // Configure endpoint
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    await page.fill('#settings-endpoint-url', 'https://api.example.com/dispatch');
    await page.click('#btn-settings-dispatch-save');
    await page.waitForTimeout(200);
    await page.click('#btn-settings-back');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

    // Create project with 2 recordings, each with a step
    // Recording 1
    await seedRecordedStep(page, {
      project: 'Multi',
      recording: 'Rec 1',
      actions: [
        { type: 'click', capture_mode: 'accessibility', context_id: 1, element: { text: 'A' } },
      ],
      narration: 'Step 1',
    });

    // Go back and create Recording 2
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await seedRecordedStep(page, {
      project: null,
      recording: 'Rec 2',
      actions: [
        { type: 'click', capture_mode: 'accessibility', context_id: 1, element: { text: 'B' } },
      ],
      narration: 'Step 2',
    });

    // Go to project and dispatch — should show selector
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-dispatch-project');
    await page.waitForSelector('#view-recording-selector:not(.hidden)', { timeout: 5000 });

    // Should show "Send all" option plus individual recordings
    await expect(page.locator('#recording-selector-list li')).toHaveCount(3);

    // Cancel returns to project
    await page.click('#btn-selector-cancel');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
  });
});

test.describe('Desktop Panel — Re-record Cancel', () => {
  test('cancel re-record hides banner and restores state', async ({ page }) => {
    await openPanel(page, server);

    await seedRecordedStep(page, {
      project: 'P',
      recording: 'R',
      actions: [SUBMIT_CLICK],
      narration: 'Original',
    });

    // Click re-record
    const editBtn = page.locator('[data-action="edit"]').first();
    if (await editBtn.isVisible()) {
      await editBtn.click();
      await page.waitForTimeout(300);

      // Banner should be visible
      await expect(page.locator('#rerecord-banner')).toBeVisible();

      // Cancel re-record
      await page.click('#btn-rerecord-cancel');
      await page.waitForTimeout(300);

      // Banner should be hidden
      await expect(page.locator('#rerecord-banner')).toBeHidden();
    }
  });
});

test.describe('Desktop Panel — New Project via Enter Key', () => {
  test('pressing Enter in project name field creates project', async ({ page }) => {
    await openPanel(page, server);

    await page.click('#btn-new-project');
    await page.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
    await page.fill('#new-project-name', 'Enter Project');
    await page.press('#new-project-name', 'Enter');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });

    await expect(page.locator('#project-title')).toHaveText('Enter Project');
  });

  test('pressing Enter in recording name field creates recording', async ({ page }) => {
    await openPanel(page, server);

    await createProject(page, 'P');
    await page.click('#btn-new-recording');
    await page.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
    await page.fill('#new-recording-name', 'Enter Rec');
    await page.press('#new-recording-name', 'Enter');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

    await expect(page.locator('#recording-title')).toHaveText('Enter Rec');
  });
});

test.describe('Desktop Panel — Cancel New Project/Recording', () => {
  test('cancel new project returns to projects list', async ({ page }) => {
    await openPanel(page, server);

    await page.click('#btn-new-project');
    await page.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-new-project-cancel');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
  });

  test('cancel new recording returns to project view', async ({ page }) => {
    await openPanel(page, server);

    await createProject(page, 'P');
    await page.click('#btn-new-recording');
    await page.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
    await page.click('#btn-new-recording-cancel');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
  });
});

// Regression: #977 — a review of a project's name and metadata, for a project
// held here, says that accepting it leaves the recordings as they are.
test.describe('Desktop Panel — A review of a project held here', () => {
  test('regression_977_the_review_of_a_project_rename_says_the_recordings_are_not_changed', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.edit((stored) => {
      for (const payload of stored.values()) payload.project.name = 'P renamed';
    });
    await syncServer.sync();

    await page
      .locator('#project-list li', { hasText: 'P' })
      .locator('[data-action="open-workflow"]')
      .click();

    const overlay = page.locator('#view-sync-workflow');
    await expect(overlay).toContainText('P renamed');
    await expect(overlay).toContainText(
      "Accepting changes the project's name and metadata. Your recordings are not changed; each keeps its own badge.",
    );
  });
});

// Regression: #343 — keeping a version of a conflicted recording makes the kept
// side's active steps the active ones, step by step (sync protocol SP-16): a
// step only the other side has is left deleted, and a step the kept side
// deleted stays deleted even where the other side's edit of it is newer.
test.describe('Desktop Panel — Keeping your version of a conflicted recording', () => {
  /** A UUIDv7 of now, newer than every step record made so far. */
  const newerUuid = () => {
    const ms = Date.now().toString(16).padStart(12, '0');
    return `${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-000000000343`;
  };
  /** The narrations of R's active steps in the saved blob. */
  const activeNarrations = async (page) => {
    const saved = await page.evaluate(() => JSON.parse(window.__TAURI__._getSavedState()));
    const recording = saved.projects.find((p) => p.name === 'P').recordings[0];
    return resolveActiveSteps(recording).map((s) => s.narration);
  };
  const toProjects = async (page) => {
    await page.click('#bc-projects');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
  };
  const keepYourVersion = async (page, syncServer) => {
    const messages = await syncServer.sync();
    expect(messages.some((m) => /1 conflict/.test(m))).toBe(true);
    await openFromList(page, 'P');
    await page
      .locator('#recording-list li', { hasText: 'R' })
      .locator('[data-action="open-workflow"]')
      .click();
    await expect(page.locator('#view-sync-workflow')).toBeVisible();
    await page.locator('#view-sync-workflow button', { hasText: 'Keep your version' }).click();
    await expect(page.locator('#view-sync-workflow')).toBeHidden();
  };

  test('regression_343_a_step_only_the_server_has_is_left_deleted', async ({ page }) => {
    const syncServer = await syncedProject(page, []);
    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a2');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).not.toContainText('Recording');
    await toProjects(page);
    await syncServer.edit((stored, uuid) => {
      for (const payload of stored.values()) {
        const steps = payload.recordings[0].steps;
        steps.push({ ...steps[0], uuid, logical_id: uuid, step_number: 2, narration: 'theirs' });
      }
    }, newerUuid());

    await keepYourVersion(page, syncServer);

    expect(await activeNarrations(page)).toEqual(['a1', 'a2']);
  });

  test('regression_343_a_step_you_deleted_stays_deleted_after_a_newer_server_edit', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await openFromList(page, 'P', 'R');
    await oncePanelDialog(page, (dialog) => dialog.accept());
    await page.locator('.step-item [data-action="delete"]').first().click();
    await expect(page.locator('.step-item')).toHaveCount(0);
    await toProjects(page);
    await syncServer.edit((stored, uuid) => {
      for (const payload of stored.values()) {
        const steps = payload.recordings[0].steps;
        steps.push({ ...steps[0], uuid, narration: 'changed' });
      }
    }, newerUuid());

    await keepYourVersion(page, syncServer);

    expect(await activeNarrations(page)).toEqual([]);
  });

  // Regression: #1180 — the decision put back the version the last sync saw.
  const openItem = async (page, kind) => {
    await toProjects(page);
    await openFromList(page, 'P');
    const badge = page
      .locator('#recording-list li', { hasText: 'R' })
      .locator('[data-action="open-workflow"]');
    await expect(badge).toHaveText(kind);
    await badge.click();
    await expect(page.locator('#view-sync-workflow')).toContainText('Resolve conflict');
  };
  const commitLater = async (page) => {
    await openFromList(page, 'P', 'R');
    await commitStep(page, 'later');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).not.toContainText('Recording');
  };
  const renameThere = (syncServer) =>
    syncServer.edit((stored) => {
      for (const payload of stored.values()) payload.recordings[0].name = 'R theirs';
    });

  test('regression_1180_a_step_committed_while_the_conflict_waits_is_shown_and_kept', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await openFromList(page, 'P', 'R');
    await commitStep(page, 'a2');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).not.toContainText('Recording');
    await toProjects(page);
    await renameThere(syncServer);
    expect((await syncServer.sync()).some((m) => /1 conflict/.test(m))).toBe(true);

    await commitLater(page);
    await openItem(page, 'Conflict');
    await expect(page.locator('.sync-conflict-side--local')).toContainText('later');
    await page.locator('#view-sync-workflow button', { hasText: 'Keep your version' }).click();

    await expect(page.locator('#view-sync-workflow')).toBeHidden();
    expect(await activeNarrations(page)).toEqual(['a1', 'a2', 'later']);
  });

  test('regression_1180_a_step_committed_while_a_review_waits_makes_it_a_conflict_that_holds_it', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await renameThere(syncServer);
    expect((await syncServer.sync()).some((m) => /1 change to review/.test(m))).toBe(true);

    await commitLater(page);
    await openItem(page, 'Conflict');
    await page.locator('#view-sync-workflow button', { hasText: 'Keep your version' }).click();

    await expect(page.locator('#view-sync-workflow')).toBeHidden();
    expect(await activeNarrations(page)).toEqual(['a1', 'later']);
  });
});

// Regression: #1171 — a sync that ends draws the views again, and the control
// the person was on lost focus.
test.describe('Desktop Panel — focus over a sync', () => {
  const nothingHasFocus = (page) => page.evaluate(() => document.activeElement === document.body);

  test('regression_1171_a_sync_leaves_focus_on_the_same_row_or_on_nothing', async ({ page }) => {
    const syncServer = await syncedProject(page, []);
    const del = page.locator('#project-list [data-action="delete"]');
    const before = await del.elementHandle();
    await syncServer.syncWhile(() => del.focus());
    expect(await before.evaluate((el) => el.isConnected)).toBe(false);
    await expect(del).toBeFocused();
    await syncServer.syncWhile(async () => {
      await page.mouse.click(5, (await page.viewportSize()).height - 5);
      expect(await nothingHasFocus(page)).toBe(true);
    });
    expect(await nothingHasFocus(page)).toBe(true);
  });

  test('regression_1171_sync_has_focus_again_when_it_is_done_unless_focus_was_moved', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    await syncServer.syncWhile(async () => {
      await expect(page.locator('#btn-sync')).toBeDisabled();
    });
    await expect(page.locator('#btn-sync')).toBeFocused();
    await syncServer.syncWhile(async () => {
      await page.keyboard.press('Tab');
      await page.locator('#btn-settings').focus();
    });
    await expect(page.locator('#btn-settings')).toBeFocused();
  });

  test('regression_1171_a_review_takes_focus_keeps_it_over_a_sync_and_gives_it_back', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, []);
    const rename = (stored, name) => {
      for (const p of stored.values()) p.recordings[0].name = name;
    };
    await syncServer.edit(rename, 'Renamed once');
    await syncServer.sync();
    await syncServer.edit(rename, 'Renamed twice');
    const badge = page.locator('#recording-list [data-action="open-workflow"]');
    const decline = page.locator('#view-sync-workflow [data-action="decline-review"]');
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await badge.click();
      await expect(page.locator('#btn-sync-workflow-back')).toBeFocused();
      await decline.focus();
    });
    await expect(page.locator('#view-sync-workflow')).toContainText('Renamed twice');
    await expect(decline).toBeFocused();
    await page.click('#btn-sync-workflow-back');
    await expect(badge).toBeFocused();
  });

  test('regression_1171_a_view_a_sync_closes_leaves_focus_where_the_person_has_it', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    await syncServer.edit((stored) => stored.clear());
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P');
      await page.locator('#btn-settings').focus();
    });
    await expect(page.locator('#view-projects')).toBeVisible();
    await expect(page.locator('#btn-settings')).toBeFocused();
  });
});
