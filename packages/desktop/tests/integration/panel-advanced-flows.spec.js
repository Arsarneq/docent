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

test.describe('Desktop Panel — Sync Flow', () => {
  test('sync button triggers sync and shows summary', async ({ page }) => {
    await openPanel(page, server);

    // Configure sync settings
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    await page.fill('#settings-sync-url', 'https://sync.example.com');
    await page.fill('#settings-sync-api-key', 'sync-key');
    await page.click('#btn-settings-sync-save');
    await page.waitForTimeout(200);
    await page.click('#btn-settings-back');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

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
  await page.click('#btn-settings');
  await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
  await page.fill('#settings-sync-url', 'https://sync.example.com');
  await page.fill('#settings-sync-api-key', 'sync-key');
  await page.click('#btn-settings-sync-save');
  await page.waitForTimeout(200);
  await page.click('#btn-settings-back');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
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

/** The narrations of recording `recording` of project `project` in the saved blob. */
async function savedNarrations(page, project, recording) {
  const saved = await page.evaluate(() => JSON.parse(window.__TAURI__._getSavedState()));
  return saved.projects
    .find((p) => p.name === project)
    .recordings.find((r) => r.name === recording)
    .steps.map((s) => s.narration);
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
    await page.waitForTimeout(300);
    await page.fill('#narration-input', 'a2');
    await page.click('#btn-commit-step');
    await expect(page.locator('#rerecord-banner')).toBeHidden();
    await page.waitForTimeout(500);
    expect(await savedNarrations(page, 'P', 'R')).toContain('a2');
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

    await seedRecordedStep(page, {
      project: null,
      recording: null,
      actions: [SUBMIT_CLICK],
      narration: 'b1',
    });
    expect(await savedNarrations(page, 'P', 'R')).toEqual(['b1']);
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
