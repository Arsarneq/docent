/**
 * Desktop Panel Accessibility Audit — axe-core WCAG 2.1 AA
 *
 * Scans each major panel view for accessibility violations in the desktop context.
 * Drives the real panel against the suite's shared Tauri mock
 * (`tauri-mock-fixture.js`).
 *
 * Note: This catches machine-detectable issues only. Full WCAG compliance
 * requires manual testing with assistive technologies and expert review.
 *
 * Covers issue #29 (desktop side).
 */

import { test, expect } from './coverage-fixture.js';
import {
  createProject,
  fireCaptureActions,
  installTauriMockServer,
  openPanel,
  seedRecordedStep,
} from './tauri-mock-fixture.js';
import AxeBuilder from '@axe-core/playwright';

const server = installTauriMockServer();

// ─── Helpers ──────────────────────────────────────────────────────────────────

// The stylesheet fades colors (a theme change, a hover after a click); axe
// reads the colors on screen, so each scan first waits for the fades to end
// and judges the final colors, not a blend of the old and new ones.
async function settleFades(page) {
  await page.evaluate(async () => {
    // Reading a computed style makes the browser apply pending style changes
    // now, so a fade they start is listed below. Without it a fade can begin
    // after the list is taken and the scan reads it mid-way.
    window.getComputedStyle(document.documentElement).color;
    const fades = document.getAnimations().filter((a) => a instanceof window.CSSTransition);
    // A fade that is cancelled (its element is hidden mid-way) rejects; it
    // paints nothing more, so it has ended as far as the scan goes.
    await Promise.all(fades.map((a) => a.finished.catch(() => {})));
  });
}

async function runAxe(page) {
  await settleFades(page);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return results.violations;
}

function formatViolations(violations) {
  return violations
    .map((v) => {
      const nodes = v.nodes.map((n) => `    ${n.html}`).join('\n');
      return `[${v.impact}] ${v.id}: ${v.help}\n${nodes}`;
    })
    .join('\n\n');
}

// The panel's theme is the `data-theme` attribute on the root element; the
// stylesheet reads it, so setting it is what choosing a theme in Settings does.
const THEMES = ['light', 'dark'];

async function setTheme(page, theme) {
  await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
}

async function openThemedPanel(page, theme) {
  await openPanel(page, server);
  await setTheme(page, theme);
}

async function configureEndpoint(page) {
  await page.click('#btn-settings');
  await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
  await page.fill('#settings-endpoint-url', 'https://api.example.com/dispatch');
  await page.fill('#settings-api-key', 'test-key');
  await page.click('#btn-settings-dispatch-save');
  await page.waitForTimeout(200);
  await page.click('#btn-settings-back');
  await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
}

const OK_CLICK = {
  type: 'click',
  capture_mode: 'accessibility',
  context_id: 1,
  element: { text: 'OK', tag: 'Button' },
};

// ─── Tests ────────────────────────────────────────────────────────────────────

for (const theme of THEMES)
  test.describe(`Desktop Accessibility — WCAG 2.1 AA (${theme} theme)`, () => {
    test('projects list view has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('new project form has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await page.click('#btn-new-project');
      await page.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('project detail view has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await createProject(page);
      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('new recording form has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await createProject(page);
      await page.click('#btn-new-recording');
      await page.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('recording view (narration mode) has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await seedRecordedStep(page, {
        project: 'Test Project',
        recording: 'Flow',
        actions: [OK_CLICK],
        narration: 'Click OK',
      });

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('recording view (simple mode) has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);

      // Switch to simple mode
      await page.click('#btn-settings');
      await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
      const simpleLabel = page
        .locator('input[name="recording-mode"][value="simple"]')
        .locator('..');
      await simpleLabel.scrollIntoViewIfNeeded();
      await simpleLabel.click();
      await page.waitForTimeout(200);
      await page.click('#btn-settings-back');
      await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

      // The recording view alone: nothing delivered, nothing committed.
      await seedRecordedStep(page, {
        project: 'Simple A11y',
        recording: 'Flow',
        actions: null,
        narration: null,
      });

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('the panel dialog and notice have no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await seedRecordedStep(page, {
        project: 'Test Project',
        recording: 'Flow',
        actions: [OK_CLICK],
        narration: 'Click OK',
      });
      const scan = async () => {
        await expect(page.locator('#panel-dialog')).toBeVisible();
        const violations = await runAxe(page);
        expect(violations, formatViolations(violations)).toHaveLength(0);
        await page.keyboard.press('Escape');
      };
      await page.locator('#step-list [data-action="delete"]').click();
      await scan();
      await page.click('#recording-title');
      await scan();
      await page.evaluate(async () => {
        const { createDocumentDialogs } = await import('./shared/views/dialogs.js');
        createDocumentDialogs(document).notice('A message nothing waits for.');
      });
      await expect(page.locator('#panel-notice')).toBeVisible();
      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    // Regression: #1080 — the warning's red text on the soft accent
    // background was below 4.5 to 1 in the light theme, and no scan showed it.
    // https://github.com/Arsarneq/docent/issues/1080
    test('regression_1080_recording_view_with_the_silent_hooks_warning_has_no_violations', async ({
      page,
    }) => {
      await openThemedPanel(page, theme);
      await seedRecordedStep(page, {
        project: 'Silent A11y',
        recording: 'Flow',
        actions: null,
        narration: null,
      });
      await fireCaptureActions(page, [{ type: 'hook_silent', silent_ms: 3000, timestamp: 1 }]);
      await expect(page.locator('#capture-warning')).toBeVisible();

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    // The re-record banner's accent text on the soft accent background was
    // below 4.5 to 1 in the light theme too (#1080).
    test('regression_1080_recording_view_during_a_re_record_has_no_violations', async ({
      page,
    }) => {
      await openThemedPanel(page, theme);
      await seedRecordedStep(page, {
        project: 'Test Project',
        recording: 'Flow',
        actions: [OK_CLICK],
        narration: 'Click OK',
      });
      await page.locator('[data-action="edit"]').first().click();
      await expect(page.locator('#rerecord-banner')).toBeVisible();

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    // The other texts the shared stylesheet puts on the soft accent background
    // (#1080). The views that show them need a deleted step version, a sync
    // conflict, a sync item opened in the wrong view or the extension's
    // storage near or at its limit, so the elements are put into the open
    // panel as the panel's own code writes them and judged with its stylesheet.
    test('regression_1080_text_on_the_soft_accent_background_has_no_violations', async ({
      page,
    }) => {
      await openThemedPanel(page, theme);
      await page.evaluate(() => {
        document.querySelector('#view-projects').insertAdjacentHTML(
          'afterbegin',
          `<p><span class="badge badge--deleted">deleted</span></p>
           <p><button type="button" class="attention-badge attention-badge--review">Review</button></p>
           <p><button type="button" class="attention-badge attention-badge--conflict">Conflict</button></p>
           <div class="storage-quota-banner">Storage is almost full.</div>
           <div class="storage-quota-banner exceeded">Storage is full.</div>
           <p class="sync-left-out" role="status">Left out of sync.</p>
           <p class="sync-workflow-redirect" role="status">This item is a conflict; showing the conflict resolution view instead.</p>`,
        );
      });
      await expect(page.locator('.sync-workflow-redirect')).toBeVisible();

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('step detail view has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await seedRecordedStep(page, {
        project: 'Test Project',
        recording: 'Flow',
        actions: [OK_CLICK],
        narration: 'Click OK',
      });

      await page.click('.step-narration');
      await page.waitForSelector('#view-step-detail:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('settings view has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await page.click('#btn-settings');
      await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('step history view has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await seedRecordedStep(page, {
        project: 'Test Project',
        recording: 'Flow',
        actions: [OK_CLICK],
        narration: 'Click OK',
      });

      await page.locator('[data-action="history"]').first().click();
      await page.waitForSelector('#view-history:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('recording selector view has no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await configureEndpoint(page);
      await seedRecordedStep(page, {
        project: 'Test Project',
        recording: 'R1',
        actions: [OK_CLICK],
        narration: 'Step A',
      });
      await page.click('#bc-project');
      await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await seedRecordedStep(page, {
        project: null,
        recording: 'R2',
        actions: [OK_CLICK],
        narration: 'Step B',
      });
      await page.click('#bc-project');
      await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await page.click('#btn-dispatch-project');
      await page.waitForSelector('#view-recording-selector:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(page);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('send confirmation and send result views have no violations', async ({ page }) => {
      await openThemedPanel(page, theme);
      await configureEndpoint(page);
      await seedRecordedStep(page, {
        project: 'Dispatch Project',
        recording: 'Flow',
        actions: [OK_CLICK],
        narration: 'Click OK',
      });
      // The endpoint answers; the schema fetch (for the format stamp) passes through.
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, opts) =>
          typeof url === 'string' && url.includes('session.schema.json')
            ? original(url, opts)
            : { ok: true, status: 200, json: async () => ({ success: true }) };
      });
      await page.click('#bc-project');
      await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await page.click('#btn-dispatch-project');
      await page.waitForSelector('#view-dispatch-confirm:not(.hidden)', { timeout: 5000 });
      const confirmViolations = await runAxe(page);
      expect(confirmViolations, formatViolations(confirmViolations)).toHaveLength(0);

      await page.click('#btn-confirm-send');
      await page.waitForSelector('#view-dispatch-result:not(.hidden)', { timeout: 10000 });
      const resultViolations = await runAxe(page);
      expect(resultViolations, formatViolations(resultViolations)).toHaveLength(0);
    });
  });

// Regression: #1038 — the scan read a button's colors mid-fade after a theme
// switch and reported a contrast that neither theme has.
// https://github.com/Arsarneq/docent/issues/1038
test('regression_1038_scan_reads_the_theme_after_its_fade', async ({ page }) => {
  await openPanel(page, server);
  // A slow runner is what made the fade overlap the scan; a 3 s fade makes
  // that overlap certain.
  await page.evaluate(() => {
    const sheet = document.styleSheets[0];
    sheet.insertRule('.btn { transition-duration: 3s !important; }', sheet.cssRules.length);
  });
  await setTheme(page, 'dark');
  const violations = await runAxe(page);
  expect(violations, formatViolations(violations)).toHaveLength(0);
});
