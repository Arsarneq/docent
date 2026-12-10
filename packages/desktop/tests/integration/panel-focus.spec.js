/**
 * Desktop Panel — focus after a view switch
 *
 * Each switch from one view to another that a person makes with the keyboard
 * leaves focus on a control the person can see, so the next key does
 * something. Every control is reached with Tab and worked with Enter. The
 * extension's panel is checked the same way in
 * `packages/extension/tests/e2e/specs/panel-focus.spec.js`.
 *
 * Covers issue #987, the follow-up to #973 (the New project and New recording
 * forms and the step commit).
 */

import { test, expect } from './coverage-fixture.js';
import {
  installTauriMockServer,
  openPanel,
  seedRecordedStep,
  SUBMIT_CLICK,
} from './tauri-mock-fixture.js';

const server = installTauriMockServer();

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

async function withStep(page) {
  await openPanel(page, server);
  await seedRecordedStep(page, {
    project: 'Focus',
    recording: 'Rec',
    actions: [SUBMIT_CLICK],
    narration: 'First step',
  });
}

test.describe('Desktop Panel — focus after a view switch', () => {
  test('regression_987_cancel_on_new_project_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await openPanel(page, server);
    await pressOn(page, '#btn-new-project');
    await toView(page, 'view-new-project');
    await pressOn(page, '#btn-new-project-cancel');
    await toView(page, 'view-projects');
    expect(await focusState(page)).toBe('visible btn-new-project');
  });

  test('regression_987_creating_a_project_with_enter_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await openPanel(page, server);
    await pressOn(page, '#btn-new-project');
    await tabTo(page, '#new-project-name');
    await page.keyboard.type('Focus');
    await page.keyboard.press('Enter');
    await toView(page, 'view-project');
    expect(await focusState(page)).toBe('visible btn-new-recording');
  });

  test('regression_987_cancel_on_new_recording_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'Focus',
      recording: null,
      actions: null,
      narration: null,
    });
    await pressOn(page, '#btn-new-recording');
    await toView(page, 'view-new-recording');
    await pressOn(page, '#btn-new-recording-cancel');
    await toView(page, 'view-project');
    expect(await focusState(page)).toBe('visible btn-new-recording');
  });

  test('regression_987_creating_a_recording_with_enter_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'Focus',
      recording: null,
      actions: null,
      narration: null,
    });
    await pressOn(page, '#btn-new-recording');
    await tabTo(page, '#new-recording-name');
    await page.keyboard.type('Rec');
    await page.keyboard.press('Enter');
    await toView(page, 'view-recording');
    expect(await focusState(page)).toBe('visible narration-input');
    // The Enter that created the recording did not reach the description box.
    await expect(page.locator('#narration-input')).toHaveValue('');
  });

  test('regression_987_back_from_a_step_leaves_focus_on_a_visible_control', async ({ page }) => {
    await withStep(page);
    await pressOn(page, '.step-item:nth-child(1) .step-narration');
    await toView(page, 'view-step-detail');
    await pressOn(page, '#btn-step-detail-back');
    await toView(page, 'view-recording');
    expect(await focusState(page)).toBe('visible narration-input');
  });

  test('regression_987_back_from_step_history_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await withStep(page);
    await pressOn(page, '.step-item:nth-child(1) [data-action="history"]');
    await toView(page, 'view-history');
    await pressOn(page, '#btn-history-back');
    await toView(page, 'view-recording');
    expect(await focusState(page)).toBe('visible narration-input');
  });

  test('regression_987_cancelling_a_re_record_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await withStep(page);
    await pressOn(page, '.step-item:nth-child(1) [data-action="edit"]');
    await page.waitForSelector('#btn-rerecord-cancel:visible', { timeout: 5000 });
    await pressOn(page, '#btn-rerecord-cancel');
    await page.waitForSelector('#btn-rerecord-cancel', { state: 'hidden', timeout: 5000 });
    expect(await focusState(page)).toBe('visible narration-input');
  });

  test('regression_987_back_from_settings_leaves_focus_on_a_visible_control', async ({ page }) => {
    await openPanel(page, server);
    await pressOn(page, '#btn-settings');
    await toView(page, 'view-settings');
    await pressOn(page, '#btn-settings-back');
    await toView(page, 'view-projects');
    expect(await focusState(page)).toBe('visible btn-new-project');
  });
});
