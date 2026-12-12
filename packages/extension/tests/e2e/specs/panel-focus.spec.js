/**
 * Panel — focus after a view switch
 *
 * Each switch from one view to another that a person makes with the keyboard
 * leaves focus on a control the person can see, so the next key does
 * something. Every control is reached with Tab and worked with Enter. The
 * desktop panel is checked the same way in
 * `packages/desktop/tests/integration/panel-focus.spec.js`.
 *
 * Covers issue #987, the follow-up to #973 (the New project and New recording
 * forms and the step commit).
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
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
    await use(sw);
  },

  panelPage: async ({ context, extensionId }, use) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 10000 });
    await use(page);
    await page.close();
  },
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Press Tab until the focus is on the element `selector` names; fails when it
// is not reached within `limit` presses (the control has no keyboard path).
async function tabTo(page, selector, limit = 80) {
  for (let i = 0; i < limit; i++) {
    const there = await page.evaluate((s) => document.activeElement?.matches(s) ?? false, selector);
    if (there) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab did not reach ${selector} within ${limit} presses`);
}

async function pressOn(page, selector, key = 'Enter') {
  await tabTo(page, selector);
  await page.keyboard.press(key);
}

// Where focus is: 'nowhere' (the page itself), 'hidden <id>' (a control in a
// view no longer shown), or 'visible <id>' (a control the person can see).
async function focusState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return 'nowhere';
    if (el.closest('.hidden') || el.getClientRects().length === 0) return `hidden ${el.id}`;
    return `visible ${el.id || el.getAttribute('name') || el.tagName}`;
  });
}

async function toView(page, id) {
  await page.waitForSelector(`#${id}:not(.hidden)`, { timeout: 5000 });
}

async function withProject(page) {
  await page.click('#btn-new-project');
  await page.fill('#new-project-name', 'Focus');
  await page.click('#btn-new-project-create');
  await toView(page, 'view-project');
}

async function withStep(page, serviceWorker) {
  await withProject(page);
  await page.click('#btn-new-recording');
  await page.fill('#new-recording-name', 'Rec');
  await page.click('#btn-new-recording-create');
  await toView(page, 'view-recording');
  await serviceWorker.evaluate(async () => {
    await chrome.storage.local.set({
      pendingActions: [
        { type: 'click', timestamp: Date.now(), element: { text: 'OK', selector: '#ok' } },
      ],
      pendingCount: 1,
    });
  });
  await page.waitForTimeout(300);
  await page.fill('#narration-input', 'First step');
  await page.click('#btn-commit-step');
  await expect(page.locator('.step-item')).toHaveCount(1);
  await page.waitForTimeout(300);
}

test.describe('Panel — focus after a view switch', () => {
  test('regression_987_cancel_on_new_project_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
  }) => {
    await pressOn(page, '#btn-new-project');
    await toView(page, 'view-new-project');
    await pressOn(page, '#btn-new-project-cancel');
    await toView(page, 'view-projects');
    expect(await focusState(page)).toBe('visible btn-new-project');
  });

  test('regression_987_creating_a_project_with_enter_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
  }) => {
    await pressOn(page, '#btn-new-project');
    await tabTo(page, '#new-project-name');
    await page.keyboard.type('Focus');
    await page.keyboard.press('Enter');
    await toView(page, 'view-project');
    expect(await focusState(page)).toBe('visible btn-new-recording');
  });

  test('regression_987_cancel_on_new_recording_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
  }) => {
    await withProject(page);
    await pressOn(page, '#btn-new-recording');
    await toView(page, 'view-new-recording');
    await pressOn(page, '#btn-new-recording-cancel');
    await toView(page, 'view-project');
    expect(await focusState(page)).toBe('visible btn-new-recording');
  });

  test('regression_987_creating_a_recording_with_enter_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
  }) => {
    await withProject(page);
    await pressOn(page, '#btn-new-recording');
    await tabTo(page, '#new-recording-name');
    await page.keyboard.type('Rec');
    await page.keyboard.press('Enter');
    await toView(page, 'view-recording');
    expect(await focusState(page)).toBe('visible narration-input');
    // The Enter that created the recording did not reach the description box.
    await expect(page.locator('#narration-input')).toHaveValue('');
  });

  test('regression_987_back_from_a_step_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
    serviceWorker,
  }) => {
    await withStep(page, serviceWorker);
    await pressOn(page, '.step-item:nth-child(1) .step-narration');
    await toView(page, 'view-step-detail');
    await pressOn(page, '#btn-step-detail-back');
    await toView(page, 'view-recording');
    expect(await focusState(page)).toBe('visible narration-input');
  });

  test('regression_987_back_from_step_history_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
    serviceWorker,
  }) => {
    await withStep(page, serviceWorker);
    await pressOn(page, '.step-item:nth-child(1) [data-action="history"]');
    await toView(page, 'view-history');
    await pressOn(page, '#btn-history-back');
    await toView(page, 'view-recording');
    expect(await focusState(page)).toBe('visible narration-input');
  });

  test('regression_987_cancelling_a_re_record_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
    serviceWorker,
  }) => {
    await withStep(page, serviceWorker);
    await pressOn(page, '.step-item:nth-child(1) [data-action="edit"]');
    await page.waitForSelector('#btn-rerecord-cancel:visible', { timeout: 5000 });
    await pressOn(page, '#btn-rerecord-cancel');
    await page.waitForSelector('#btn-rerecord-cancel', { state: 'hidden', timeout: 5000 });
    expect(await focusState(page)).toBe('visible narration-input');
  });

  test('regression_987_back_from_settings_leaves_focus_on_a_visible_control', async ({
    panelPage: page,
  }) => {
    await pressOn(page, '#btn-settings');
    await toView(page, 'view-settings');
    await pressOn(page, '#btn-settings-back');
    await toView(page, 'view-projects');
    expect(await focusState(page)).toBe('visible btn-new-project');
  });
});
