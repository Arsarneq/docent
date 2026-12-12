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
  installTauriMockServer,
  openPanel,
  seedRecordedStep,
} from './tauri-mock-fixture.js';
import AxeBuilder from '@axe-core/playwright';

const server = installTauriMockServer();

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function runAxe(page) {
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

async function openThemedPanel(page, theme) {
  await openPanel(page, server);
  await page.evaluate(async (t) => {
    document.documentElement.setAttribute('data-theme', t);
    // A theme change fades colors through the stylesheet's transitions; axe
    // reads the colors on screen, so the scan waits for those to settle and
    // judges the theme, not a blend of the old and new ones.
    window.getComputedStyle(document.documentElement).color;
    const fades = document.getAnimations().filter((a) => a instanceof window.CSSTransition);
    await Promise.all(fades.map((a) => a.finished));
  }, theme);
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
