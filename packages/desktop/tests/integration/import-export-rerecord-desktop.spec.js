/**
 * Desktop E2E Tests — Import, Export, Re-record, and Drag Reorder
 *
 * Covers the desktop side of issue #30:
 * - Import: invoke('import_file') returns JSON → project appears in list
 * - Export: invoke('export_file') called with valid JSON
 * - Re-record: edit step → new actions → commit → narration updated
 * - Drag reorder: move step → verify step_number changes persist
 */

import { test, expect } from './coverage-fixture.js';
import {
  fireCaptureActions,
  installTauriMockServer,
  openPanel,
  seedRecordedStep,
} from './tauri-mock-fixture.js';
import { composePlatform } from '../../../../scripts/build-schemas.js';
import { stampFromSchema } from '../../../../packages/shared/lib/format-stamp.js';

// Derive the docent_format stamp from the current composed schema rather than
// hardcoding a version. Import validates the stamp against the schema_version
// `const`, so a hardcoded version breaks on every schema bump — deriving it
// means these fixtures need ZERO edits when the schema version changes.
const DESKTOP_STAMP = stampFromSchema(composePlatform('desktop-windows'));

const server = installTauriMockServer();

// ─── Helpers ──────────────────────────────────────────────────────────────────

const LOGIN_CLICK = {
  type: 'click',
  capture_mode: 'accessibility',
  context_id: 1,
  element: { text: 'Login', tag: 'Button', selector: '#btn' },
};

const EXPORT_SEED = {
  project: 'Export Test',
  recording: 'Flow A',
  actions: [LOGIN_CLICK],
  narration: 'Click the login button',
};

// ─── Import Flow ──────────────────────────────────────────────────────────────

test.describe('Desktop Import Flow', () => {
  test('importing via native dialog adds project to list', async ({ page }) => {
    await openPanel(page, server);

    // Set up the mock to return a valid import JSON
    const importData = {
      docent_format: DESKTOP_STAMP,
      project: {
        project_id: '019e0000-0000-7000-8000-000000000001',
        name: 'Imported Project',
        created_at: '2026-01-01T00:00:00.000Z',
      },
      recordings: [
        {
          recording_id: '019e0000-0000-7000-8000-000000000002',
          name: 'Imported Recording',
          created_at: '2026-01-01T00:00:00.000Z',
          steps: [
            {
              uuid: '019e0000-0000-7000-8000-000000000003',
              logical_id: '019e0000-0000-7000-8000-000000000004',
              step_number: 1,
              created_at: '2026-01-01T00:00:00.000Z',
              narration: 'Imported step',
              narration_source: 'typed',
              actions: [
                {
                  type: 'click',
                  timestamp: 1000,
                  capture_mode: 'accessibility',
                  context_id: 1,
                  x: 10,
                  y: 20,
                  element: {
                    tag: 'Button',
                    id: null,
                    name: null,
                    role: null,
                    type: null,
                    text: 'OK',
                    selector: 'OK',
                  },
                },
              ],
              deleted: false,
            },
          ],
        },
      ],
    };

    await page.evaluate((data) => {
      window.__TAURI__._setImportResult(JSON.stringify(data));
    }, importData);

    // Click import
    await page.click('#btn-import-project');
    await page.waitForTimeout(500);

    // Project should appear in the list
    await expect(page.locator('.card-item')).toHaveCount(1);
    await expect(page.locator('.card-item-name')).toContainText('Imported Project');
  });
});

// ─── Export Flow ──────────────────────────────────────────────────────────────

test.describe('Desktop Export Flow', () => {
  test('export calls invoke with valid JSON', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, EXPORT_SEED);

    // Go to project view
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });

    // Click export
    await page.click('#btn-export-project');
    await page.waitForTimeout(500);

    // Check what was exported via the mock
    const lastExport = await page.evaluate(() => window.__TAURI__._getLastExport());

    expect(lastExport).not.toBeNull();
    expect(lastExport.defaultName).toMatch(/\.docent\.json$/);

    const exported = JSON.parse(lastExport.data);
    expect(exported.project).toBeDefined();
    expect(exported.project.name).toBe('Export Test');
    expect(exported.recordings).toHaveLength(1);
    expect(exported.recordings[0].name).toBe('Flow A');
    expect(exported.recordings[0].steps).toHaveLength(1);
    expect(exported.recordings[0].steps[0].narration).toBe('Click the login button');
    expect(exported.recordings[0].steps[0].actions).toHaveLength(1);
  });
});

// ─── Re-record Flow ───────────────────────────────────────────────────────────

test.describe('Desktop Re-record Flow', () => {
  test('edit step → new actions → commit → narration updated', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, EXPORT_SEED);

    // Verify initial step
    await expect(page.locator('.step-narration')).toContainText('Click the login button');

    // Click edit (re-record) on the step
    await page.locator('[data-action="edit"]').first().click();
    await page.waitForTimeout(500);

    // Should show re-record banner
    await expect(page.locator('#rerecord-banner')).toBeVisible();

    // Simulate new capture event for the re-record
    await fireCaptureActions(page, [
      {
        type: 'type',
        timestamp: Date.now(),
        capture_mode: 'accessibility',
        context_id: 1,
        element: { selector: '#email', tag: 'Input' },
        value: 'new@test.com',
      },
    ]);
    await page.waitForTimeout(300);

    // Update narration and commit
    await page.fill('#narration-input', 'Updated: type email address');
    await page.click('#btn-commit-step');
    await page.waitForTimeout(500);

    // Re-record banner should be hidden
    await expect(page.locator('#rerecord-banner')).toBeHidden();

    // Step narration should be updated
    await expect(page.locator('.step-narration')).toContainText('Updated: type email address');

    // Still only 1 step (re-record replaces, doesn't add)
    await expect(page.locator('.step-item')).toHaveCount(1);
  });

  // Regression for the pattern docent#666 reports on the extension: leaving
  // the recording view through a breadcrumb while a step is being re-recorded
  // must end the re-record, as Cancel does. Kept, the next recording's first
  // commit was stored as a new version of the earlier recording's step (its
  // logical id), and the banner showed again in a recording it did not belong to.
  for (const [label, crumb, reopenProject] of [
    ['project breadcrumb', '#bc-project', false],
    ['Projects breadcrumb', '#bc-projects', true],
  ]) {
    test(`leaving a re-record through the ${label} ends it`, async ({ page }) => {
      await openPanel(page, server);
      await seedRecordedStep(page, {
        project: 'P',
        recording: 'A',
        actions: [LOGIN_CLICK],
        narration: 'a1',
      });

      await page.locator('[data-action="edit"]').first().click();
      await expect(page.locator('#rerecord-banner')).toBeVisible();

      await page.click(crumb);
      if (reopenProject) {
        await page.waitForSelector('#view-projects:not(.hidden)');
        await page
          .locator('#project-list li', { hasText: 'P' })
          .locator('[data-action="open"]')
          .first()
          .click();
      }
      await page.waitForSelector('#view-project:not(.hidden)');

      await seedRecordedStep(page, {
        project: null,
        recording: 'B',
        actions: null,
        narration: null,
      });
      await expect(page.locator('#rerecord-banner')).toBeHidden();
      await expect(page.locator('#narration-input')).toHaveValue('');

      await seedRecordedStep(page, {
        project: null,
        recording: null,
        actions: [LOGIN_CLICK],
        narration: 'b1',
      });

      const saved = await page.evaluate(() => JSON.parse(window.__TAURI__._getSavedState()));
      const recordings = saved.projects.find((p) => p.name === 'P').recordings;
      const idsOf = (name) =>
        recordings.find((r) => r.name === name).steps.map((s) => s.logical_id);
      const [a1] = idsOf('A');
      expect(idsOf('A')).toHaveLength(1);
      expect(idsOf('B')).toHaveLength(1);
      expect(idsOf('B')).not.toContain(a1);
    });
  }

  // What a re-record captured belongs to the step it re-records: leaving
  // through a breadcrumb discards it, as Cancel does, so it never becomes the
  // pending actions of another, existing recording opened next.
  test('leaving a re-record through a breadcrumb discards what it captured', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [LOGIN_CLICK],
      narration: 'a1',
    });
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)');
    await seedRecordedStep(page, {
      project: null,
      recording: 'B',
      actions: [LOGIN_CLICK],
      narration: 'b0',
    });
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)');

    const openRecordingNamed = (name) =>
      page
        .locator('#recording-list li', { hasText: name })
        .locator('[data-action="open"]')
        .first()
        .click();

    await openRecordingNamed('A');
    await page.waitForSelector('#view-recording:not(.hidden)');
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await fireCaptureActions(page, [{ ...LOGIN_CLICK, timestamp: Date.now() }]);
    await expect(page.locator('#pending-action-count')).toHaveText('1');

    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)');
    await openRecordingNamed('B');
    await page.waitForSelector('#view-recording:not(.hidden)');

    await page.fill('#narration-input', 'b1');
    await expect(page.locator('#btn-commit-step')).toBeDisabled();
  });

  // A re-recorded step keeps its place: committing the re-record of the first
  // of two steps leaves it first, with its new narration.
  test('a re-recorded step keeps its place among the steps', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'R',
      actions: [LOGIN_CLICK],
      narration: 'first',
    });
    await seedRecordedStep(page, {
      project: null,
      recording: null,
      actions: [LOGIN_CLICK],
      narration: 'second',
    });

    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await fireCaptureActions(page, [{ ...LOGIN_CLICK, timestamp: Date.now() }]);
    await expect(page.locator('#pending-action-count')).toHaveText('1');
    await page.fill('#narration-input', 'first, again');
    await page.click('#btn-commit-step');
    await expect(page.locator('#rerecord-banner')).toBeHidden();

    await expect(page.locator('.step-item .step-narration')).toHaveText(['first, again', 'second']);
  });

  // What a cancelled re-record captured is dropped with it.
  test('cancelling a re-record drops what it captured', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, EXPORT_SEED);
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await fireCaptureActions(page, [{ ...LOGIN_CLICK, timestamp: Date.now() }]);
    await expect(page.locator('#pending-action-count')).toHaveText('1');

    await page.click('#btn-rerecord-cancel');
    await expect(page.locator('#rerecord-banner')).toBeHidden();

    await page.fill('#narration-input', 'after the cancel');
    await expect(page.locator('#btn-commit-step')).toBeDisabled();
  });

  // Actions captured and not committed stay with their recording: a new
  // recording starts with nothing pending.
  test('a new recording starts with no actions pending', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [LOGIN_CLICK],
      narration: null,
    });
    await expect(page.locator('#pending-action-count')).toHaveText('1');

    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)');
    await seedRecordedStep(page, { project: null, recording: 'B', actions: null, narration: null });

    await page.fill('#narration-input', 'b1');
    await expect(page.locator('#btn-commit-step')).toBeDisabled();
  });
});

// ─── Drag Reorder Flow ────────────────────────────────────────────────────────

test.describe('Desktop Drag Reorder Flow', () => {
  test('drag step to new position → order persists after navigation', async ({ page }) => {
    await openPanel(page, server);

    // Create project with recording
    await seedRecordedStep(page, {
      project: 'Reorder Test',
      recording: 'R',
      actions: null,
      narration: null,
    });

    // Commit 3 steps
    for (const label of ['First', 'Second', 'Third']) {
      await seedRecordedStep(page, {
        project: null,
        recording: null,
        actions: [
          {
            type: 'click',
            capture_mode: 'accessibility',
            context_id: 1,
            element: { text: label, tag: 'Button' },
          },
        ],
        narration: label,
      });
    }

    // Verify initial order
    const steps = page.locator('.step-narration');
    await expect(steps.nth(0)).toContainText('First');
    await expect(steps.nth(1)).toContainText('Second');
    await expect(steps.nth(2)).toContainText('Third');

    // Drag the third step to the first position
    const thirdStep = page.locator('.step-item').nth(2);
    const firstStep = page.locator('.step-item').nth(0);
    await thirdStep.dragTo(firstStep);
    await page.waitForTimeout(500);

    // Verify new order after drag
    await expect(steps.nth(0)).toContainText('Third');
    await expect(steps.nth(1)).toContainText('First');
    await expect(steps.nth(2)).toContainText('Second');

    // Navigate away and back to verify persistence
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await page.click('[data-action="open"]');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

    // Order should persist
    const stepsAfter = page.locator('.step-narration');
    await expect(stepsAfter.nth(0)).toContainText('Third');
    await expect(stepsAfter.nth(1)).toContainText('First');
    await expect(stepsAfter.nth(2)).toContainText('Second');
  });
});
