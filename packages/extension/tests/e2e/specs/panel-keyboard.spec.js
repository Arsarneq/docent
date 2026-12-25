/**
 * Panel — the main flow with the keyboard alone
 *
 * Creates a project, records two steps, opens a step, reorders the steps,
 * renames the recording and the project, and exports, pressing no pointer
 * button: each control is reached with Tab (a control Tab does not reach fails
 * the test) and worked with Enter, Space or Alt+Up and Alt+Down. The text the
 * person types goes in through the keyboard too. Only what the person does
 * outside the panel is placed by the test: the captured actions. The simple-mode focus case of #973 sets simple mode with
 * a click, as the other suites do: the mode is its setup, not what it checks.
 *
 * Covers issues #950 and #973.
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import { waitForPanelStart, waitForWorkerStart } from '../helpers/extension-started.js';
import fs from 'fs';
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

async function typeInto(page, selector, text) {
  await tabTo(page, selector);
  await page.keyboard.type(text);
}

// One captured click, placed where the panel reads what the step holds.
async function placePendingClick(serviceWorker) {
  await serviceWorker.evaluate(async () => {
    await chrome.storage.local.set({
      pendingActions: [
        { type: 'click', timestamp: Date.now(), element: { text: 'OK', selector: '#ok' } },
      ],
      pendingCount: 1,
    });
  });
}

async function narrations(page) {
  return page.locator('.step-item .step-narration').allTextContents();
}

// ─── Tests ────────────────────────────────────────────────────────────────────

test.describe('Panel — main flow with the keyboard alone', () => {
  test('create, record, open a step, reorder, rename and export', async ({
    panelPage,
    serviceWorker,
  }) => {
    const page = panelPage;

    // Create a project and a recording.
    await pressOn(page, '#btn-new-project');
    await typeInto(page, '#new-project-name', 'Keys Project');
    await pressOn(page, '#btn-new-project-create');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await pressOn(page, '#btn-new-recording');
    await typeInto(page, '#new-recording-name', 'Keys Flow');
    await pressOn(page, '#btn-new-recording-create');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

    // Record two steps.
    for (const narration of ['First step', 'Second step']) {
      await serviceWorker.evaluate(async () => {
        await chrome.storage.local.set({
          pendingActions: [
            { type: 'click', timestamp: Date.now(), element: { text: 'OK', selector: '#ok' } },
          ],
          pendingCount: 1,
        });
      });
      await page.waitForTimeout(300);
      await typeInto(page, '#narration-input', narration);
      await pressOn(page, '#btn-commit-step');
      await expect(page.locator('.step-item')).toHaveCount(narration === 'First step' ? 1 : 2);
      await page.waitForTimeout(500);
    }
    expect(await narrations(page)).toEqual(['First step', 'Second step']);

    // Open a step's recorded actions, and come back.
    await tabTo(page, '.step-item:nth-child(1) .step-narration');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#view-step-detail:not(.hidden)', { timeout: 5000 });
    await pressOn(page, '#btn-step-detail-back');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

    // Move the second step up one place; focus stays on it and its place is said.
    await tabTo(page, '.step-item:nth-child(2) .step-narration');
    await page.keyboard.press('Alt+ArrowUp');
    await expect.poll(() => narrations(page)).toEqual(['Second step', 'First step']);
    await expect(page.locator('.step-item:nth-child(1) .step-narration')).toBeFocused();
    await expect(page.locator('#step-reorder-status')).toHaveText('Step 2 moved to place 1 of 2');
    // Back down again, then up once more.
    await page.keyboard.press('Alt+ArrowDown');
    await expect.poll(() => narrations(page)).toEqual(['First step', 'Second step']);
    await expect(page.locator('.step-item:nth-child(2) .step-narration')).toBeFocused();
    await page.keyboard.press('Alt+ArrowUp');
    await expect.poll(() => narrations(page)).toEqual(['Second step', 'First step']);

    // Rename the recording.
    await pressOn(page, '#recording-title');
    await expect(page.locator('#panel-dialog-input')).toBeFocused();
    await page.keyboard.type('Keys Flow renamed');
    await page.keyboard.press('Enter');
    await expect(page.locator('#recording-title')).toHaveText('Keys Flow renamed');

    // Rename the project, then export it.
    await pressOn(page, '#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await pressOn(page, '#project-title', 'Space');
    await expect(page.locator('#panel-dialog-input')).toBeFocused();
    await page.keyboard.type('Keys Project renamed');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(page.locator('#panel-dialog-ok')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#project-title')).toHaveText('Keys Project renamed');
    await tabTo(page, '#btn-export-project');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.keyboard.press('Enter'),
    ]);
    const exported = JSON.parse(fs.readFileSync(await download.path(), 'utf-8'));
    expect(exported.project.name).toBe('Keys Project renamed');
    expect(exported.recordings[0].name).toBe('Keys Flow renamed');
    // The export carries each move as it was made; the last two entries are the
    // order the person ended on.
    expect(exported.recordings[0].steps.map((s) => s.narration).slice(-2)).toEqual([
      'Second step',
      'First step',
    ]);
  });

  // docent#973: New project and New recording opened with focus on nothing, so
  // text typed at once went nowhere; and a committed step left focus nowhere.
  test('regression_973_new_forms_take_typing_at_once_and_commit_keeps_focus', async ({
    panelPage,
    serviceWorker,
  }) => {
    const page = panelPage;

    await pressOn(page, '#btn-new-project');
    await page.waitForSelector('#view-new-project:not(.hidden)', { timeout: 5000 });
    await page.keyboard.type('Typed Project');
    await expect(page.locator('#new-project-name')).toHaveValue('Typed Project');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });

    await pressOn(page, '#btn-new-recording');
    await page.waitForSelector('#view-new-recording:not(.hidden)', { timeout: 5000 });
    await page.keyboard.type('Typed Recording');
    await expect(page.locator('#new-recording-name')).toHaveValue('Typed Recording');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

    await placePendingClick(serviceWorker);
    await page.waitForTimeout(300);
    await typeInto(page, '#narration-input', 'First step');
    await pressOn(page, '#btn-commit-step');
    await expect(page.locator('.step-item')).toHaveCount(1);
    // Focus is where the next step starts, and the next step can be typed at once.
    await expect(page.locator('#narration-input')).toBeFocused();
    await page.keyboard.type('Second step');
    await expect(page.locator('#narration-input')).toHaveValue('Second step');
  });

  test('regression_973_simple_mode_commit_keeps_focus_on_the_step_type', async ({
    panelPage,
    serviceWorker,
  }) => {
    const page = panelPage;
    // The mode is set the way the other suites set it; it is not what is tested.
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings:not(.hidden)', { timeout: 5000 });
    const simpleLabel = page.locator('input[name="recording-mode"][value="simple"]').locator('..');
    await simpleLabel.scrollIntoViewIfNeeded();
    await simpleLabel.click();
    await page.waitForTimeout(200);
    await page.click('#btn-settings-back');
    await page.waitForSelector('#view-projects:not(.hidden)', { timeout: 5000 });

    await pressOn(page, '#btn-new-project');
    await typeInto(page, '#new-project-name', 'Simple Project');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await pressOn(page, '#btn-new-recording');
    await typeInto(page, '#new-recording-name', 'Simple Recording');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

    await placePendingClick(serviceWorker);
    await page.waitForTimeout(300);
    await pressOn(page, '#btn-commit-step-simple');
    await expect(page.locator('.step-item')).toHaveCount(1);
    await expect(page.locator('input[name="step-type"]:checked')).toBeFocused();
  });

  test('regression_973_focus_moved_during_a_commit_stays_where_it_was_put', async ({
    panelPage,
    serviceWorker,
  }) => {
    const page = panelPage;
    await pressOn(page, '#btn-new-project');
    await page.keyboard.type('Held Project');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await pressOn(page, '#btn-new-recording');
    await page.keyboard.type('Held Recording');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });

    await placePendingClick(serviceWorker);
    await page.waitForTimeout(300);
    await typeInto(page, '#narration-input', 'Held step');
    // Hold the panel's next step commit until the test lets it through, so the
    // commit is still running while the person moves focus.
    await page.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message, ...rest) => {
        if (message?.type !== 'STEP_COMMIT') return original(message, ...rest);
        chrome.runtime.sendMessage = original;
        return new Promise((resolve) => {
          window.__releaseCommit = () => resolve(original(message, ...rest));
        });
      };
    });
    await pressOn(page, '#btn-commit-step');
    await page.waitForFunction(() => typeof window.__releaseCommit === 'function');
    // While the step is being saved, the person moves back to Clear.
    await page.keyboard.press('Shift+Tab');
    const movedTo = await page.evaluate(() => {
      const el = document.activeElement;
      el.dataset.focusMark = '973';
      return el === document.body ? 'body' : el.id || el.tagName;
    });
    expect(movedTo).toBe('btn-clear-step');
    await page.evaluate(() => window.__releaseCommit());
    await expect(page.locator('.step-item')).toHaveCount(1);
    await expect(page.locator('[data-focus-mark="973"]')).toBeFocused();
    await expect(page.locator('#narration-input')).not.toBeFocused();
  });
});
