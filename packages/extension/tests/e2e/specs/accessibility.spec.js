/**
 * Accessibility Audit — axe-core WCAG 2.1 AA
 *
 * Scans each major panel view for accessibility violations.
 * Uses @axe-core/playwright to run automated checks.
 *
 * Note: This catches machine-detectable issues only. Full WCAG compliance
 * requires manual testing with assistive technologies and expert review.
 *
 * Covers issue #29.
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import { waitForPanelStart, waitForWorkerStart } from '../helpers/extension-started.js';
import AxeBuilder from '@axe-core/playwright';
import path from 'path';
import { fileURLToPath } from 'url';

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
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await waitForPanelStart(page);
    await use(page);
    await page.close();
  },
});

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

async function createProjectAndRecording(panelPage, serviceWorker) {
  await panelPage.click('#btn-new-project');
  await panelPage.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
  await panelPage.fill('#new-project-name', 'A11y Test');
  await panelPage.click('#btn-new-project-create');
  await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
  await panelPage.click('#btn-new-recording');
  await panelPage.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
  await panelPage.fill('#new-recording-name', 'Flow');
  await panelPage.click('#btn-new-recording-create');
  await panelPage.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

  // Commit a step so we have content to inspect
  await serviceWorker.evaluate(async () => {
    await chrome.storage.local.set({
      pendingActions: [
        { type: 'click', timestamp: Date.now(), element: { text: 'OK', selector: '#ok' } },
      ],
      pendingCount: 1,
    });
  });
  await panelPage.waitForTimeout(300);
  await panelPage.fill('#narration-input', 'Click OK');
  await panelPage.click('#btn-commit-step');
  await panelPage.waitForTimeout(500);
}

// The panel's theme is the `data-theme` attribute on the root element; the
// stylesheet reads it, so setting it is what choosing a theme in Settings does.
const THEMES = ['light', 'dark'];

async function setTheme(panelPage, theme) {
  await panelPage.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
}

async function configureEndpoint(panelPage) {
  await panelPage.click('#btn-settings');
  await panelPage.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
  await panelPage.fill('#settings-endpoint-url', 'https://api.test/dispatch');
  await panelPage.fill('#settings-api-key', 'key');
  await panelPage.click('#btn-settings-dispatch-save');
  await panelPage.waitForTimeout(200);
  await panelPage.click('#btn-settings-back');
  await panelPage.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

for (const theme of THEMES)
  test.describe(`Accessibility — WCAG 2.1 AA (${theme} theme)`, () => {
    test.beforeEach(async ({ panelPage }) => {
      await setTheme(panelPage, theme);
    });

    test('projects list view has no violations', async ({ panelPage }) => {
      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('new project form has no violations', async ({ panelPage }) => {
      await panelPage.click('#btn-new-project');
      await panelPage.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('project detail view has no violations', async ({ panelPage }) => {
      // Create a project to get to the detail view
      await panelPage.click('#btn-new-project');
      await panelPage.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
      await panelPage.fill('#new-project-name', 'A11y Project');
      await panelPage.click('#btn-new-project-create');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('new recording form has no violations', async ({ panelPage }) => {
      await panelPage.click('#btn-new-project');
      await panelPage.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
      await panelPage.fill('#new-project-name', 'A11y');
      await panelPage.click('#btn-new-project-create');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await panelPage.click('#btn-new-recording');
      await panelPage.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('recording view (narration mode) has no violations', async ({
      panelPage,
      serviceWorker,
    }) => {
      await createProjectAndRecording(panelPage, serviceWorker);

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('recording view (simple mode) has no violations', async ({
      panelPage,
      serviceWorker: _serviceWorker,
    }) => {
      // Switch to simple mode via settings
      await panelPage.click('#btn-settings');
      await panelPage.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
      const simpleLabel = panelPage
        .locator('input[name="recording-mode"][value="simple"]')
        .locator('..');
      await simpleLabel.scrollIntoViewIfNeeded();
      await simpleLabel.click();
      await panelPage.waitForTimeout(200);
      await panelPage.click('#btn-settings-back');
      await panelPage.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

      // Create project and recording (without committing a step — simple mode has different flow)
      await panelPage.click('#btn-new-project');
      await panelPage.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
      await panelPage.fill('#new-project-name', 'A11y Simple');
      await panelPage.click('#btn-new-project-create');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await panelPage.click('#btn-new-recording');
      await panelPage.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
      await panelPage.fill('#new-recording-name', 'Flow');
      await panelPage.click('#btn-new-recording-create');
      await panelPage.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('step detail view has no violations', async ({ panelPage, serviceWorker }) => {
      await createProjectAndRecording(panelPage, serviceWorker);

      // Open step detail
      await panelPage.click('.step-narration');
      await panelPage.waitForSelector('#view-step-detail:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('settings view has no violations', async ({ panelPage }) => {
      await panelPage.click('#btn-settings');
      await panelPage.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('step history view has no violations', async ({ panelPage, serviceWorker }) => {
      await createProjectAndRecording(panelPage, serviceWorker);

      // Open history
      await panelPage.locator('[data-action="history"]').first().click();
      await panelPage.waitForSelector('#view-history:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('recording selector view has no violations', async ({ panelPage, serviceWorker }) => {
      await configureEndpoint(panelPage);
      await createProjectAndRecording(panelPage, serviceWorker);
      await panelPage.click('#bc-project');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await panelPage.click('#btn-new-recording');
      await panelPage.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
      await panelPage.fill('#new-recording-name', 'Second');
      await panelPage.click('#btn-new-recording-create');
      await panelPage.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });
      await serviceWorker.evaluate(async () => {
        await chrome.storage.local.set({
          pendingActions: [
            { type: 'click', timestamp: Date.now(), element: { text: 'OK', selector: '#ok' } },
          ],
          pendingCount: 1,
        });
      });
      await panelPage.waitForTimeout(300);
      await panelPage.fill('#narration-input', 'Click OK again');
      await panelPage.click('#btn-commit-step');
      await panelPage.waitForTimeout(500);
      await panelPage.click('#bc-project');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await panelPage.click('#btn-dispatch-project');
      await panelPage.waitForSelector('#view-recording-selector:not(.hidden)', { timeout: 5000 });

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    test('send confirmation and send result views have no violations', async ({
      panelPage,
      serviceWorker,
    }) => {
      await configureEndpoint(panelPage);
      await createProjectAndRecording(panelPage, serviceWorker);
      await panelPage.click('#bc-project');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      // The endpoint answers; the schema fetch (for the format stamp) passes through.
      await panelPage.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, opts) =>
          typeof url === 'string' && url.includes('session.schema.json')
            ? original(url, opts)
            : { ok: true, status: 200, json: async () => ({}) };
      });
      await panelPage.click('#btn-dispatch-project');
      await panelPage.waitForSelector('#view-dispatch-confirm:not(.hidden)', { timeout: 5000 });
      const confirmViolations = await runAxe(panelPage);
      expect(confirmViolations, formatViolations(confirmViolations)).toHaveLength(0);

      await panelPage.click('#btn-confirm-send');
      await panelPage.waitForSelector('#view-dispatch-result:not(.hidden)', { timeout: 10000 });
      const resultViolations = await runAxe(panelPage);
      expect(resultViolations, formatViolations(resultViolations)).toHaveLength(0);
    });

    test('the panel dialog and notice have no violations', async ({ panelPage, serviceWorker }) => {
      await createProjectAndRecording(panelPage, serviceWorker);
      const scan = async () => {
        await expect(panelPage.locator('#panel-dialog')).toBeVisible();
        const violations = await runAxe(panelPage);
        expect(violations, formatViolations(violations)).toHaveLength(0);
        await panelPage.keyboard.press('Escape');
      };
      await panelPage.locator('#step-list [data-action="delete"]').click();
      await scan();
      await panelPage.click('#recording-title');
      await scan();
      await panelPage.evaluate(async () => {
        const { createDocumentDialogs } = await import('../shared/views/dialogs.js');
        const dialogs = createDocumentDialogs(document);
        dialogs.notice('A message nothing waits for.');
      });
      await expect(panelPage.locator('#panel-notice')).toBeVisible();
      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    // Regression: #1080 — the re-record banner's text colors failed contrast
    // on the soft accent background; the desktop panel's scan holds them, so
    // this one does too.
    // https://github.com/Arsarneq/docent/issues/1080
    test('regression_1080_recording_view_during_a_re_record_has_no_violations', async ({
      panelPage,
      serviceWorker,
    }) => {
      await createProjectAndRecording(panelPage, serviceWorker);
      await panelPage.locator('#step-list [data-action="edit"]').first().click();
      await expect(panelPage.locator('#rerecord-banner')).toBeVisible();

      const violations = await runAxe(panelPage);
      expect(violations, formatViolations(violations)).toHaveLength(0);
    });

    // Regression: #1080 — the storage banner's text colors failed contrast on
    // the soft accent background, before the limit and at it. The banner is
    // written the way the panel receives it from the worker (docent#127); the
    // exceeded band has its own color.
    // https://github.com/Arsarneq/docent/issues/1080
    for (const band of ['warn', 'exceeded']) {
      test(`regression_1080_storage_quota_banner_in_the_${band}_band_has_no_violations`, async ({
        panelPage,
        serviceWorker,
      }) => {
        await serviceWorker.evaluate(
          (b) =>
            chrome.storage.local.set({
              docentStorageQuota: {
                band: b,
                paused: true,
                override: false,
                bytesInUse: b === 'warn' ? 9e6 : 1.05e7,
              },
            }),
          band,
        );
        await expect(panelPage.locator('#storage-quota-banner')).toBeVisible();

        const violations = await runAxe(panelPage);
        expect(violations, formatViolations(violations)).toHaveLength(0);
      });
    }
  });

// Regression: #1038 — the scan read a button's colors mid-fade after a theme
// switch and reported a contrast that neither theme has.
// https://github.com/Arsarneq/docent/issues/1038
test('regression_1038_scan_reads_the_theme_after_its_fade', async ({ panelPage }) => {
  // A slow runner is what made the fade overlap the scan; a 3 s fade makes
  // that overlap certain.
  await panelPage.evaluate(() => {
    const sheet = document.styleSheets[0];
    sheet.insertRule('.btn { transition-duration: 3s !important; }', sheet.cssRules.length);
  });
  await setTheme(panelPage, 'dark');
  const violations = await runAxe(panelPage);
  expect(violations, formatViolations(violations)).toHaveLength(0);
});

// Regression (no issue): the scan's wait for fades failed with an AbortError
// when a fade was cancelled while it waited. A fade whose element is hidden
// while it runs is cancelled and its promise rejects; it paints nothing more,
// so it has ended as far as the scan goes, and the wait must not fail.
test('regression_noissue_a_fade_cancelled_while_the_scan_waits_does_not_fail_the_scan', async ({
  panelPage,
}) => {
  await panelPage.evaluate(() => {
    const sheet = document.styleSheets[0];
    sheet.insertRule('.btn { transition-duration: 3s !important; }', sheet.cssRules.length);
  });
  await setTheme(panelPage, 'dark');
  // The wait takes its list of fades first, then the buttons are hidden while
  // their 3 s fades run.
  const settled = settleFades(panelPage);
  const running = await panelPage.evaluate(() => {
    const fading = document
      .getAnimations()
      .filter(
        (a) =>
          a instanceof window.CSSTransition &&
          a.playState === 'running' &&
          a.effect?.target?.classList?.contains('btn'),
      ).length;
    for (const b of document.querySelectorAll('.btn')) b.style.display = 'none';
    return fading;
  });
  expect(running, 'a button fade was running when the buttons were hidden').toBeGreaterThan(0);
  await expect(settled).resolves.toBeUndefined();
});
