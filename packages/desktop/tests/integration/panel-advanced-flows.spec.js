/**
 * Desktop Panel — Advanced Flow Tests
 *
 * Tests dispatch send with mocked fetch, sync flow, a sync that ends while a
 * recording or a re-record is open, inline rename,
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
 * change. `hold()` makes the next sync wait at its first request until
 * `release()`, as when the network is slow and the person moves on meanwhile.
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
    let open = null;
    window.__syncServer = {
      stored,
      hold() {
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
      if (gate) await gate;
      const method = opts?.method ?? 'GET';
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
  const run = async (whileHeld) => {
    const messages = [];
    const onDialog = (dialog) => {
      messages.push(dialog.message());
      dialog.accept();
    };
    page.on('dialog', onDialog);
    if (whileHeld) await page.evaluate(() => window.__syncServer.hold());
    await page.click('#btn-sync');
    if (whileHeld) {
      await expect(page.locator('#btn-sync')).toHaveText('Syncing…');
      await whileHeld();
      await page.evaluate(() => window.__syncServer.release());
    }
    await expect(page.locator('#btn-sync')).toHaveText('Sync');
    await expect.poll(() => messages.length).toBeGreaterThan(0);
    page.off('dialog', onDialog);
    return messages;
  };
  return {
    /** One sync that runs to its end. */
    sync: () => run(null),
    /** One sync held at its first request while `meanwhile` runs, then let through. */
    syncWhile: (meanwhile) => run(meanwhile),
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
    page.on('dialog', (dialog) => dialog.accept());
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
      const summary = page.waitForEvent('dialog');
      await page.evaluate(() => window.__releaseSync());
      await (await summary).accept();
      await expect(page.locator('#btn-sync')).toHaveText('Sync');
    },
  };
}

/** Open project `project` and, when named, its recording `recording`. */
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

  test('regression_879_sync_end_leaves_a_recording_whose_project_it_removed', async ({ page }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    await syncServer.edit(deleteP);
    let stops;
    const messages = await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await page.click('#btn-toggle-recording');
      await expect(page.locator('#recording-badge')).toContainText('Recording');
      stops = (await invokesOf(page, 'stop_capture')).length;
    });

    await expect(page.locator('#view-projects')).toBeVisible();
    expect(messages.some((m) => /"P" .*removed/.test(m))).toBe(true);
    expect(await invokesOf(page, 'stop_capture')).toHaveLength(stops + 1);
    await expect(page.locator('#project-list li', { hasText: 'P' })).toHaveCount(0);
  });

  test('regression_879_sync_end_leaves_a_recording_it_removed_for_its_project', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, ['deletions']);
    // Another client deleted R and kept P.
    await syncServer.edit((stored) => {
      for (const payload of stored.values()) payload.recordings = [];
    });
    let stops;
    const messages = await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await page.click('#btn-toggle-recording');
      await expect(page.locator('#recording-badge')).toContainText('Recording');
      stops = (await invokesOf(page, 'stop_capture')).length;
    });

    await expect(page.locator('#view-project')).toBeVisible();
    expect(messages).toContain('Recording "R" was removed by the sync.');
    expect(await invokesOf(page, 'stop_capture')).toHaveLength(stops + 1);
    await expect(page.locator('#recording-list li', { hasText: 'R' })).toHaveCount(0);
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
      await expect(page.locator('#sync-workflow-overlay')).toBeVisible();
    });

    await expect(page.locator('#view-projects')).toBeVisible();
    await expect(page.locator('#sync-workflow-overlay')).toBeHidden();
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
      await expect(page.locator('#sync-workflow-overlay')).toContainText('Renamed once');
    });

    await expect(page.locator('#sync-workflow-overlay')).toBeVisible();
    await expect(page.locator('#sync-workflow-overlay')).toContainText('Renamed twice');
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

  test('regression_879_sync_end_records_into_the_recording_it_replaced', async ({ page }) => {
    const syncServer = await syncedProject(page, ['updates']);
    await syncServer.edit(appendServerStep);
    await syncServer.syncWhile(() => openFromList(page, 'P', 'R'));

    await expect(page.locator('#view-recording')).toBeVisible();
    await expect(page.locator('.step-item')).toHaveCount(2);
    await commitStep(page, 'after the sync');
    await expect
      .poll(() => savedNarrations(page, 'P', 'R'))
      .toEqual(['a1', 'from the server', 'after the sync']);
  });

  test('regression_879_sync_end_redraws_the_recording_it_replaced_under_another_view', async ({
    page,
  }) => {
    const syncServer = await syncedProject(page, ['updates']);
    await syncServer.edit(appendServerStep);
    await syncServer.syncWhile(async () => {
      await openFromList(page, 'P', 'R');
      await page.locator('.step-item [data-action="history"]').first().click();
      await page.waitForSelector('#view-history:not(.hidden)', { timeout: 5000 });
    });

    await page.click('#btn-history-back');
    await expect(page.locator('#view-recording')).toBeVisible();
    await expect(page.locator('.step-item')).toHaveCount(2);
    await expect(page.locator('#step-list')).toContainText('from the server');
  });
});

test.describe('Desktop Panel — Inline Rename', () => {
  test('rename project via prompt dialog', async ({ page }) => {
    await openPanel(page, server);

    await createProject(page, 'Original Name');

    // Handle the prompt dialog
    page.on('dialog', async (dialog) => {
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

    page.on('dialog', async (dialog) => {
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
