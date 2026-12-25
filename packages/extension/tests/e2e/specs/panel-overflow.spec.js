/**
 * Panel — no sideways scroll between 280 px and 420 px
 *
 * The stylesheet's floor is 280 px and the desktop window opens at 420 px.
 * Each view is opened at both widths with long names and a long endpoint
 * address, none of which has a space to wrap at, and the test fails when the
 * page scrolls sideways or a button sits past the panel's right edge.
 * The desktop panel is checked the same way in
 * `packages/desktop/tests/integration/panel-overflow.spec.js`.
 *
 * Covers issue #951. The extension's Local control block, which sits outside
 * the views, is also held to the views' margin (issue #1167).
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import { waitForPanelStart, waitForWorkerStart } from '../helpers/extension-started.js';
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

const WIDTHS = [280, 420];
const LONG_PROJECT = 'A_project_name_without_any_spaces_that_is_quite_long_indeed_yes';
const LONG_RECORDING = 'A_recording_name_without_any_spaces_that_is_quite_long_indeed_yes';
const LONG_NARRATION = 'A_step_text_without_any_spaces_that_is_quite_long_indeed_yes_really_long';
const LONG_ENDPOINT =
  'https://api.example.com/dispatch/a_path_without_any_break_at_all_so_long_yes';

// How far the visible view reaches past the panel's right edge: the page's own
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
    .soft(await overflowOf(page), `${label}: px past the panel's right edge`)
    .toBeLessThanOrEqual(0);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

for (const width of WIDTHS) {
  test.describe(`Panel — long names at ${width} px`, () => {
    test('every view fits', async ({ panelPage, serviceWorker }) => {
      await panelPage.setViewportSize({ width, height: 800 });
      await expectFits(panelPage, 'projects list');
      // What the last sync left out, as the panel writes it above the projects.
      await panelPage.locator('#sync-left-out').evaluate(
        (el, [recording, project]) => {
          el.textContent = `Left out of sync. The next sync takes each of these once you have done this:\n• "${recording}" in "${project}" was open: leave it in every window that shows it.`;
          el.classList.remove('hidden');
        },
        [LONG_RECORDING, LONG_PROJECT],
      );
      await expectFits(panelPage, 'projects list (a recording left out)');

      await panelPage.click('#btn-settings');
      await panelPage.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
      await panelPage.fill('#settings-endpoint-url', LONG_ENDPOINT);
      await panelPage.fill('#settings-api-key', 'key');
      await expectFits(panelPage, 'settings');
      await panelPage.click('#btn-settings-dispatch-save');
      await panelPage.waitForTimeout(200);
      await panelPage.click('#btn-settings-back');
      await panelPage.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

      await panelPage.click('#btn-new-project');
      await panelPage.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'new project');
      await panelPage.fill('#new-project-name', LONG_PROJECT);
      await panelPage.click('#btn-new-project-create');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'project (no recordings)');

      await panelPage.click('#btn-new-recording');
      await panelPage.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'new recording');
      await panelPage.fill('#new-recording-name', LONG_RECORDING);
      await panelPage.click('#btn-new-recording-create');
      await panelPage.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'recording (empty)');

      await serviceWorker.evaluate(async () => {
        await chrome.storage.local.set({
          pendingActions: [
            { type: 'click', timestamp: Date.now(), element: { text: 'OK', selector: '#ok' } },
          ],
          pendingCount: 1,
        });
      });
      await panelPage.waitForTimeout(300);
      await panelPage.fill('#narration-input', LONG_NARRATION);
      await panelPage.click('#btn-commit-step');
      await panelPage.waitForTimeout(500);
      await expectFits(panelPage, 'recording (with a step)');

      await panelPage.click('.step-narration');
      await panelPage.waitForSelector('#view-step-detail:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'step detail');
      await panelPage.click('#btn-step-detail-back');
      await panelPage.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

      await panelPage.locator('[data-action="history"]').first().click();
      await panelPage.waitForSelector('#view-history:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'step history');
      await panelPage.click('#btn-history-back');
      await panelPage.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

      await panelPage.click('#bc-project');
      await panelPage.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'project (with a recording)');

      // The panel's own dialog and notice, holding long names.
      await panelPage.click('#recording-list [data-action="delete"]');
      await expect(panelPage.locator('#panel-dialog')).toBeVisible();
      await expectFits(panelPage, 'delete question');
      await panelPage.keyboard.press('Escape');
      await panelPage.evaluate(async (name) => {
        const { createDocumentDialogs } = await import('../shared/views/dialogs.js');
        createDocumentDialogs(document).notice(`Project "${name}" was removed by the sync.`);
      }, LONG_PROJECT);
      await expectFits(panelPage, 'notice');
      await panelPage.click('#panel-notice-dismiss');

      await panelPage.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, opts) =>
          typeof url === 'string' && url.includes('session.schema.json')
            ? original(url, opts)
            : { ok: true, status: 200, json: async () => ({}) };
      });
      await panelPage.click('#btn-dispatch-project');
      await panelPage.waitForSelector('#view-dispatch-confirm:not(.hidden)', { timeout: 5000 });
      await expectFits(panelPage, 'send confirmation');
      await panelPage.click('#btn-confirm-send');
      await panelPage.waitForSelector('#view-dispatch-result:not(.hidden)', { timeout: 10000 });
      await expectFits(panelPage, 'send result');
    });
  });
}

// Regression: #1167 — the Local control setup block sat flush against both edges
// of the panel. https://github.com/Arsarneq/docent/issues/1167
for (const width of WIDTHS) {
  test.describe(`Panel — Local control block at ${width} px`, () => {
    test('regression_1167_local_control_keeps_the_side_margin', async ({ panelPage }) => {
      await panelPage.setViewportSize({ width, height: 800 });
      await panelPage.click('#btn-settings');
      await panelPage.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
      await panelPage.click('#btn-control-channel');
      await panelPage.waitForSelector('#control-channel-setup:not(.hidden)', { timeout: 5000 });

      await expectFits(panelPage, 'Local control');

      const found = await panelPage.evaluate(() => {
        const block = document.getElementById('control-channel-setup');
        const header = document.querySelector('header').getBoundingClientRect();
        const back = document.getElementById('btn-settings-back').getBoundingClientRect();
        const edge = Math.max(document.documentElement.clientWidth, 280);
        const boxes = [...block.children]
          .map((el) => el.getBoundingClientRect())
          .filter((box) => box.width > 0);
        return {
          // The views' own side margin, as the Back button shows it.
          margin: back.left,
          left: Math.min(...boxes.map((box) => box.left)),
          right: edge - Math.max(...boxes.map((box) => box.right)),
          top: Math.min(...boxes.map((box) => box.top)) - header.bottom,
        };
      });

      expect(found.left, 'left side margin').toBeCloseTo(found.margin, 0);
      expect(found.right, 'right side margin').toBeCloseTo(found.margin, 0);
      expect(found.top, 'gap below the header').toBeGreaterThanOrEqual(found.margin);
    });
  });
}
