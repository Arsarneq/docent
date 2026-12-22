/**
 * Desktop Panel — no sideways scroll between 280 px and 420 px
 *
 * The stylesheet's floor is 280 px and the desktop window opens at 420 px.
 * Each view is opened at both widths with long names and a long endpoint
 * address, none of which has a space to wrap at, and the test fails when the
 * page scrolls sideways or a button sits past the window's right edge.
 * The extension's panel is checked the same way in
 * `packages/extension/tests/e2e/specs/panel-overflow.spec.js`.
 *
 * Covers issue #951.
 */

import { test, expect } from './coverage-fixture.js';
import {
  createProject,
  installTauriMockServer,
  openPanel,
  seedRecordedStep,
} from './tauri-mock-fixture.js';

const server = installTauriMockServer();

const WIDTHS = [280, 420];
const LONG_PROJECT = 'A_project_name_without_any_spaces_that_is_quite_long_indeed_yes';
const LONG_RECORDING = 'A_recording_name_without_any_spaces_that_is_quite_long_indeed_yes';
const LONG_NARRATION = 'A_step_text_without_any_spaces_that_is_quite_long_indeed_yes_really_long';
const LONG_ENDPOINT =
  'https://api.example.com/dispatch/a_path_without_any_break_at_all_so_long_yes';

const CLICK = {
  type: 'click',
  capture_mode: 'accessibility',
  context_id: 1,
  element: { text: 'OK', tag: 'Button' },
};

// How far the visible view reaches past the window's right edge: the page's own
// sideways scroll, or a button that sits (cut) beyond it.
async function overflowOf(page) {
  return page.evaluate(() => {
    // The stylesheet's floor is 280 px of content: a scrollbar beside it makes the
    // window narrower than the floor, which is the floor's own doing, not a view's.
    const edge = Math.max(document.documentElement.clientWidth, 280);
    let reach = document.documentElement.scrollWidth - edge;
    for (const el of document.querySelectorAll('button, input, a, h1, h2, h3, [role="button"]')) {
      if (el.closest('.hidden')) continue;
      const box = el.getBoundingClientRect();
      if (box.width === 0) continue;
      reach = Math.max(reach, Math.ceil(box.right - edge));
    }
    return reach;
  });
}

async function expectFits(page, label) {
  expect
    .soft(await overflowOf(page), `${label}: px past the window's right edge`)
    .toBeLessThanOrEqual(0);
}

for (const width of WIDTHS) {
  test.describe(`Desktop Panel — long names at ${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test('every view fits', async ({ page }) => {
      await openPanel(page, server);
      await expectFits(page, 'projects list');
      // What the last sync left out, as the panel writes it above the projects.
      await page.locator('#sync-left-out').evaluate(
        (el, [recording, project]) => {
          el.textContent = `Left out of sync. The next sync takes each of these once you have done this:\n• "${recording}" in "${project}" was open: leave it in every window that shows it.`;
          el.classList.remove('hidden');
        },
        [LONG_RECORDING, LONG_PROJECT],
      );
      await expectFits(page, 'projects list (a recording left out)');

      await page.click('#btn-settings');
      await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
      await page.fill('#settings-endpoint-url', LONG_ENDPOINT);
      await page.fill('#settings-api-key', 'test-key');
      await expectFits(page, 'settings');
      await page.click('#btn-settings-dispatch-save');
      await page.waitForTimeout(200);
      await page.click('#btn-settings-back');
      await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

      await page.click('#btn-new-project');
      await page.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
      await expectFits(page, 'new project');
      await page.click('#btn-new-project-cancel').catch(() => {});
      await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

      await createProject(page, LONG_PROJECT);
      await expectFits(page, 'project (no recordings)');

      await page.click('#btn-new-recording');
      await page.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
      await expectFits(page, 'new recording');
      await page.fill('#new-recording-name', LONG_RECORDING);
      await page.click('#btn-new-recording-create');
      await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });
      await expectFits(page, 'recording (empty)');

      await seedRecordedStep(page, {
        project: null,
        recording: null,
        actions: [CLICK],
        narration: LONG_NARRATION,
      });
      await expectFits(page, 'recording (with a step)');

      await page.click('.step-narration');
      await page.waitForSelector('#view-step-detail:not(.hidden)', { timeout: 5000 });
      await expectFits(page, 'step detail');
      await page.click('#btn-step-detail-back');
      await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

      await page.locator('[data-action="history"]').first().click();
      await page.waitForSelector('#view-history:not(.hidden)', { timeout: 5000 });
      await expectFits(page, 'step history');
      await page.click('#btn-history-back');
      await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

      await page.click('#bc-project');
      await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await expectFits(page, 'project (with a recording)');

      // The panel's own dialog and notice, holding long names.
      await page.click('#recording-list [data-action="delete"]');
      await expect(page.locator('#panel-dialog')).toBeVisible();
      await expectFits(page, 'delete question');
      await page.keyboard.press('Escape');
      await page.evaluate(async (name) => {
        const { createDocumentDialogs } = await import('./shared/views/dialogs.js');
        createDocumentDialogs(document).notice(`Project "${name}" was removed by the sync.`);
      }, LONG_PROJECT);
      await expectFits(page, 'notice');
      await page.click('#panel-notice-dismiss');

      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, opts) =>
          typeof url === 'string' && url.includes('session.schema.json')
            ? original(url, opts)
            : { ok: true, status: 200, json: async () => ({ success: true }) };
      });
      await page.click('#btn-dispatch-project');
      await page.waitForSelector('#view-dispatch-confirm:not(.hidden)', { timeout: 5000 });
      await expectFits(page, 'send confirmation');
      await page.click('#btn-confirm-send');
      await page.waitForSelector('#view-dispatch-result:not(.hidden)', { timeout: 10000 });
      await expectFits(page, 'send result');
    });
  });
}
