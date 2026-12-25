/**
 * Desktop Panel — where focus is
 *
 * After every switch, press, delete, error, message and redraw focus is on the
 * control the person carries on from (shared-interaction-model.md, "Focus is
 * where the person carries on"), so the next key does something. The ways are
 * worked with the mouse and with the keyboard: Tab to the control and Enter. The
 * extension's panel is checked the same way in
 * `packages/extension/tests/e2e/specs/panel-focus.spec.js`.
 *
 * Covers issues #987 (a view switch), #1120 and #1171 (going back, redraws,
 * errors, waiting controls and held keys).
 */

import { test, expect } from './coverage-fixture.js';
import {
  onPanelDialog,
  oncePanelDialog,
} from '../../../shared/tests/support/panel-dialog-events.js';
import {
  fireCaptureActions,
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
    await expect(page.locator(narration(1))).toBeFocused();
  });

  test('regression_987_back_from_step_history_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await withStep(page);
    await pressOn(page, '.step-item:nth-child(1) [data-action="history"]');
    await toView(page, 'view-history');
    await pressOn(page, '#btn-history-back');
    await toView(page, 'view-recording');
    await expect(page.locator(row('step-list', 1, 'history'))).toBeFocused();
  });

  test('regression_987_cancelling_a_re_record_leaves_focus_on_a_visible_control', async ({
    page,
  }) => {
    await withStep(page);
    await pressOn(page, '.step-item:nth-child(1) [data-action="edit"]');
    await page.waitForSelector('#btn-rerecord-cancel:visible', { timeout: 5000 });
    await pressOn(page, '#btn-rerecord-cancel');
    await page.waitForSelector('#btn-rerecord-cancel', { state: 'hidden', timeout: 5000 });
    await expect(page.locator(row('step-list', 1, 'edit'))).toBeFocused();
  });

  test('regression_987_back_from_settings_leaves_focus_on_a_visible_control', async ({ page }) => {
    await openPanel(page, server);
    await pressOn(page, '#btn-settings');
    await toView(page, 'view-settings');
    await pressOn(page, '#btn-settings-back');
    await toView(page, 'view-projects');
    expect(await focusState(page)).toBe('visible btn-settings');
  });
});

// ─── Going back, redraws and errors (docent#1171) ─────────────────────────────

async function commitOne(page, name) {
  const steps = await page.locator('.step-item').count();
  await fireCaptureActions(page, [SUBMIT_CLICK]);
  await page.fill('#narration-input', name);
  await page.click('#btn-commit-step');
  await expect(page.locator('.step-item')).toHaveCount(steps + 1);
  await expect(page.locator('#narration-input')).toHaveValue('');
}

async function withSteps(page, names) {
  await openPanel(page, server);
  await projectNamed(page, 'Steps');
  await recordingNamed(page, 'Rec');
  for (const name of names) await commitOne(page, name);
}

/** Make the next save the panel asks for fail, as late as a slow disk; the ones after it work. */
const failNextSave = (page) =>
  page.evaluate(() => {
    const { invoke } = window.__TAURI__.core;
    let failed = false;
    window.__TAURI__.core.invoke = async (cmd, args) => {
      if (cmd !== 'save_state' || failed) return invoke(cmd, args);
      failed = true;
      await new Promise((resolve) => setTimeout(resolve, 100));
      throw new Error('disk full');
    };
  });

const row = (list, n, action) => `#${list} li:nth-child(${n}) [data-action="${action}"]`;
const narration = (n) => `#step-list li:nth-child(${n}) .step-narration`;

// `press` works a control the way the person does: with a click, or by
// reaching it with the keyboard and pressing Enter.
const WAYS = {
  mouse: (page, selector) => page.click(selector),
  keyboard: (page, selector) => pressOn(page, selector),
};

// The person holds a key a moment too long: the browser repeats it.
async function holdEnterOn(page, selector) {
  await tabTo(page, selector);
  for (let i = 0; i < 4; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
}

// The panel as it is while the person works in another window. What a test
// does to it meanwhile is done with script: a real click would bring it front.
const behind = (page) =>
  page.evaluate(() => {
    document.hasFocus = () => false;
  });
const inFront = (page) =>
  page.evaluate(() => {
    delete document.hasFocus;
    window.dispatchEvent(new window.Event('focus'));
  });

async function projectNamed(page, name) {
  await page.click('#btn-new-project');
  await page.fill('#new-project-name', name);
  await page.click('#btn-new-project-create');
  await toView(page, 'view-project');
}

async function recordingNamed(page, name) {
  await page.click('#btn-new-recording');
  await page.fill('#new-recording-name', name);
  await page.click('#btn-new-recording-create');
  await toView(page, 'view-recording');
}

for (const [way, press] of Object.entries(WAYS)) {
  test.describe(`Desktop Panel — going back, redraws and errors, by ${way}`, () => {
    test(`regression_1171_back_to_a_list_returns_to_the_row_left_${way}`, async ({ page }) => {
      await openPanel(page, server);
      for (const name of ['Alpha', 'Bravo', 'Charlie']) {
        await projectNamed(page, name);
        await press(page, '#bc-projects');
        await toView(page, 'view-projects');
        // The project just made is the row left.
        await expect(
          page.locator('#project-list li', { hasText: name }).locator('[data-action="open"]'),
        ).toBeFocused();
      }
      await press(page, row('project-list', 2, 'open'));
      await toView(page, 'view-project');
      await expect(page.locator('#btn-new-recording')).toBeFocused();
      await recordingNamed(page, 'R1');
      await page.click('#bc-project');
      await toView(page, 'view-project');
      await recordingNamed(page, 'R2');
      await press(page, '#bc-project');
      await toView(page, 'view-project');
      await expect(page.locator(row('recording-list', 2, 'open'))).toBeFocused();
      await press(page, row('recording-list', 1, 'open'));
      await toView(page, 'view-recording');
      await press(page, '#bc-projects');
      await toView(page, 'view-projects');
      await expect(page.locator(row('project-list', 2, 'open'))).toBeFocused();
    });

    test(`regression_1171_back_in_a_recording_returns_to_the_control_pressed_${way}`, async ({
      page,
    }) => {
      await withSteps(page, ['one', 'two', 'three']);
      await press(page, narration(2));
      await toView(page, 'view-step-detail');
      await expect(page.locator('#btn-step-detail-back')).toBeFocused();
      await press(page, '#btn-step-detail-back');
      await expect(page.locator(narration(2))).toBeFocused();

      await press(page, row('step-list', 2, 'history'));
      await toView(page, 'view-history');
      await press(page, '#btn-history-back');
      await expect(page.locator(row('step-list', 2, 'history'))).toBeFocused();

      await press(page, row('step-list', 2, 'edit'));
      await expect(page.locator('#rerecord-banner')).toBeVisible();
      await expect(page.locator('#narration-input')).toBeFocused();
      await press(page, '#btn-rerecord-cancel');
      await expect(page.locator('#rerecord-banner')).toBeHidden();
      await expect(page.locator(row('step-list', 2, 'edit'))).toBeFocused();
    });

    test(`regression_1171_settings_takes_focus_and_gives_it_back_${way}`, async ({ page }) => {
      await openPanel(page, server);
      await press(page, '#btn-settings');
      await toView(page, 'view-settings');
      await expect(page.locator('#btn-settings-back')).toBeFocused();
      await press(page, '#btn-settings-back');
      await toView(page, 'view-projects');
      await expect(page.locator('#btn-settings')).toBeFocused();
    });

    test(`regression_1171_an_error_puts_focus_in_its_field_${way}`, async ({ page }) => {
      await openPanel(page, server);
      await page.click('#btn-settings');
      for (const [field, save, error] of [
        ['settings-endpoint-url', 'btn-settings-dispatch-save', 'settings-endpoint-error'],
        ['settings-sync-url', 'btn-settings-sync-save', 'settings-sync-error'],
      ]) {
        await page.fill(`#${field}`, 'not an address');
        await press(page, `#${save}`);
        await expect(page.locator(`#${error}`)).toBeVisible();
        await expect(page.locator(`#${field}`)).toBeFocused();
        // A screen reader reads the error with the field.
        await expect(page.locator(`#${field}`)).toHaveAttribute('aria-invalid', 'true');
        await expect(page.locator(`#${field}`)).toHaveAccessibleDescription(
          await page.locator(`#${error}`).innerText(),
        );
        await page.fill(`#${field}`, 'https://localhost:1/x');
        await press(page, `#${save}`);
        await expect(page.locator(`#${error}`)).toBeHidden();
        await expect(page.locator(`#${save}`)).toBeFocused();
        await expect(page.locator(`#${field}`)).not.toHaveAttribute('aria-invalid');
        await expect(page.locator(`#${field}`)).toHaveAccessibleDescription('');
      }
    });

    test(`regression_1171_a_deleted_row_gives_focus_to_the_row_in_its_place_${way}`, async ({
      page,
    }) => {
      await withSteps(page, ['one', 'two', 'three']);
      await onPanelDialog(page, (dialog) => dialog.accept());
      await press(page, row('step-list', 2, 'delete'));
      await expect(page.locator('#step-list li')).toHaveCount(2);
      await expect(page.locator(narration(2))).toBeFocused(); // the third moved up
      await press(page, row('step-list', 2, 'delete'));
      await expect(page.locator('#step-list li')).toHaveCount(1);
      await expect(page.locator(narration(1))).toBeFocused(); // the one before
      await press(page, row('step-list', 1, 'delete'));
      await expect(page.locator('#step-list li')).toHaveCount(0);
      await expect(page.locator('#narration-input')).toBeFocused(); // none left

      await page.click('#bc-project');
      await press(page, row('recording-list', 1, 'delete'));
      await expect(page.locator('#recording-list li')).toHaveCount(0);
      await expect(page.locator('#btn-new-recording')).toBeFocused();

      await page.click('#bc-projects');
      await projectNamed(page, 'Second');
      await page.click('#bc-projects');
      await press(page, row('project-list', 1, 'delete'));
      await expect(page.locator('#project-list li')).toHaveCount(1);
      await expect(page.locator(row('project-list', 1, 'open'))).toBeFocused();
    });

    test(`regression_1171_metadata_rows_take_and_pass_on_focus_${way}`, async ({ page }) => {
      await openPanel(page, server);
      await projectNamed(page, 'Meta');
      await page.click('#project-metadata-section summary');
      const key = (n) => page.locator('#project-metadata-list .metadata-key').nth(n);
      for (const n of [0, 1]) {
        await press(page, '#btn-add-project-metadata');
        await expect(key(n)).toBeFocused();
        await page.keyboard.type(`k${n}`);
      }
      await press(page, '#project-metadata-list .metadata-row:nth-child(1) .metadata-remove');
      await expect(page.locator('#project-metadata-list .metadata-row')).toHaveCount(1);
      await expect(key(0)).toBeFocused();
      await press(page, '#project-metadata-list .metadata-row:nth-child(1) .metadata-remove');
      await expect(page.locator('#project-metadata-list .metadata-row')).toHaveCount(0);
      await expect(page.locator('#btn-add-project-metadata')).toBeFocused();
    });
  });
}

test.describe('Desktop Panel — keys held down, choices and other windows', () => {
  test('regression_1171_a_held_enter_presses_one_control', async ({ page }) => {
    await withSteps(page, ['one', 'two']);
    await page.click('#bc-projects');
    await toView(page, 'view-projects');
    await holdEnterOn(page, '#btn-new-project');
    await expect(page.locator('#new-project-name')).toBeFocused();
    await expect(page.locator('#view-new-project')).toBeVisible();
    await page.click('#btn-new-project-cancel');
    await holdEnterOn(page, row('project-list', 1, 'open'));
    await expect(page.locator('#btn-new-recording')).toBeFocused();
    await holdEnterOn(page, row('recording-list', 1, 'open'));
    await expect(page.locator('#narration-input')).toBeFocused();
    await expect(page.locator('#narration-input')).toHaveValue('');
  });

  test('regression_1171_the_views_of_a_dispatch_take_focus_and_give_it_back', async ({ page }) => {
    await withSteps(page, ['one']);
    await page.click('#bc-project');
    await recordingNamed(page, 'Second');
    await commitOne(page, 'other');
    await page.click('#btn-settings');
    await page.fill('#settings-endpoint-url', 'http://localhost:1/x');
    await page.click('#btn-settings-dispatch-save');
    await page.click('#btn-settings-back');
    await toView(page, 'view-recording');
    await page.click('#bc-project');
    await toView(page, 'view-project');
    await pressOn(page, '#btn-dispatch-project');
    await toView(page, 'view-recording-selector');
    await expect(page.locator('#recording-selector-list li:nth-child(1) button')).toBeFocused();
    await pressOn(page, '#recording-selector-list li:nth-child(2) button');
    await toView(page, 'view-dispatch-confirm');
    await expect(page.locator('#btn-confirm-send')).toBeFocused();
    await pressOn(page, '#btn-confirm-cancel');
    await toView(page, 'view-project');
    await expect(page.locator('#btn-dispatch-project')).toBeFocused();
    await pressOn(page, '#btn-dispatch-project');
    await pressOn(page, '#recording-selector-list li:nth-child(2) button');
    await pressOn(page, '#btn-confirm-send'); // nothing listens on this port
    await toView(page, 'view-dispatch-result');
    await expect(page.locator('#btn-result-back')).toBeFocused();
    await pressOn(page, '#btn-result-back');
    await toView(page, 'view-project');
    await expect(page.locator('#btn-dispatch-project')).toBeFocused();
  });

  test('regression_1171_a_re_record_in_simple_mode_starts_on_the_step_type', async ({ page }) => {
    await withSteps(page, ['one']);
    await page.click('#btn-settings');
    await page.locator('input[name="recording-mode"][value="simple"]').locator('..').click();
    await page.click('#btn-settings-back');
    await pressOn(page, row('step-list', 1, 'edit'));
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await expect(page.locator('input[name="step-type"]:checked')).toBeFocused();
  });

  test('regression_1171_nothing_moves_focus_while_the_panel_is_behind_another_window', async ({
    page,
  }) => {
    await withSteps(page, ['one', 'two']);
    await page.locator(row('step-list', 1, 'history')).focus();
    await page.evaluate(() => {
      window.focused = 0;
      document.addEventListener('focusin', () => window.focused++);
    });
    await behind(page);
    await page.evaluate(() => document.getElementById('bc-project').click());
    await toView(page, 'view-project');
    await page.evaluate(() => document.getElementById('btn-settings').click());
    await toView(page, 'view-settings');
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => window.focused)).toBe(0);
    // Back in front, the person finds focus in the view that is shown.
    await inFront(page);
    await expect(page.locator('#btn-settings-back')).toBeFocused();
  });

  test('regression_1171_a_move_due_while_the_person_is_away_is_made_on_the_way_back', async ({
    page,
  }) => {
    await withSteps(page, ['one']);
    const rerecord = page.locator(row('step-list', 1, 'edit'));
    const press = (locator) => locator.evaluate((el) => el.click());
    // Its button stays in sight, unlike one a view switch hides.
    await rerecord.focus();
    await behind(page);
    await press(rerecord);
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await page.waitForTimeout(200);
    await expect(page.locator('#narration-input')).not.toBeFocused();
    await inFront(page);
    await expect(page.locator('#narration-input')).toBeFocused();

    // Cancel goes away with its banner, and leads back to the step's button.
    await page.locator('#btn-rerecord-cancel').focus();
    await behind(page);
    await press(page.locator('#btn-rerecord-cancel'));
    await expect(page.locator('#rerecord-banner')).toBeHidden();
    await page.waitForTimeout(200);
    await inFront(page);
    await expect(rerecord).toBeFocused();

    // The list is drawn again before the person is back: still the pressed button.
    await behind(page);
    await press(rerecord);
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const list = document.getElementById('step-list');
      list.replaceChildren(...[...list.children].map((each) => each.cloneNode(true)));
    });
    await inFront(page);
    await expect(page.locator('#narration-input')).toBeFocused();
  });

  test('regression_1171_focus_moved_on_while_a_step_is_saved_stays_there', async ({ page }) => {
    await withSteps(page, ['one']);
    await fireCaptureActions(page, [SUBMIT_CLICK]);
    await page.fill('#narration-input', 'two');
    await page.evaluate(() => {
      const { invoke } = window.__TAURI__.core;
      const held = new Promise((resolve) => (window.letSave = resolve));
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'save_state') await held;
        return invoke(cmd, args);
      };
    });
    await page.click('#btn-commit-step');
    const history = page.locator(row('step-list', 1, 'history'));
    await history.focus();
    await page.evaluate(() => window.letSave());
    // The list is drawn again with the new step, and the row is still theirs.
    await expect(page.locator('.step-item')).toHaveCount(2);
    await expect(history).toBeFocused();
  });

  test('regression_1171_a_press_that_leaves_focus_alone_is_no_click_beside', async ({ page }) => {
    await withSteps(page, ['one', 'two']);
    await page.locator(narration(1)).focus();
    // As on a scrollbar: the press reaches the page and focus stays.
    await page.evaluate(() =>
      document.addEventListener('mousedown', (e) => e.preventDefault(), { once: true }),
    );
    await page.mouse.click(5, (await page.viewportSize()).height - 5);
    await expect(page.locator(narration(1))).toBeFocused();
    await page.keyboard.press('Alt+ArrowDown');
    await expect(page.locator(narration(2))).toHaveText(/one/);
    await expect(page.locator(narration(2))).toBeFocused();
  });

  test('regression_1171_a_step_moved_by_key_stays_in_view', async ({ page }) => {
    await withSteps(page, ['one', 'two', 'three']);
    // Rows so tall that the last one is out of view while the first is in it.
    await page.evaluate(() => {
      const sheet = new window.CSSStyleSheet();
      sheet.replaceSync('.step-item { min-height: 700px }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
    await page.locator(narration(1)).focus();
    for (const place of [2, 3]) {
      await page.keyboard.press('Alt+ArrowDown');
      await expect(page.locator(narration(place))).toHaveText(/one/);
      await expect(page.locator(narration(place))).toBeFocused();
      await expect(page.locator(narration(place))).toBeInViewport();
    }
  });

  test('regression_1171_a_step_that_could_not_be_saved_leaves_focus_where_the_next_starts', async ({
    page,
  }) => {
    await withSteps(page, ['one']);
    await failNextSave(page);
    await fireCaptureActions(page, [SUBMIT_CLICK]);
    await page.fill('#narration-input', 'two');
    await page.click('#btn-commit-step');
    await expect(page.locator('#panel-dialog-message')).toContainText('Save failed');
    // The button the message was opened from is off until there is a next step.
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel-dialog')).toBeHidden();
    await expect(page.locator('#btn-commit-step')).toBeDisabled();
    await expect(page.locator('#narration-input')).toBeFocused();
  });

  // Typing metadata while a slow disk refuses the save: the message comes in
  // the notice, so the field keeps focus.
  async function noticeWhileTyping(page) {
    await openPanel(page, server);
    await projectNamed(page, 'Meta');
    await page.click('#project-metadata-section summary');
    await page.click('#btn-add-project-metadata');
    await failNextSave(page);
    await page.keyboard.type('owner');
    // Leaving the key saves it.
    await page.keyboard.press('Tab');
    await expect(page.locator('#panel-notice')).toContainText('Save failed');
    await page.keyboard.type('Ada');
  }

  test('regression_1171_dismiss_gives_focus_back_to_the_field_typed_in', async ({ page }) => {
    await noticeWhileTyping(page);
    await page.click('#panel-notice-dismiss');
    await expect(page.locator('#panel-notice')).toBeHidden();
    const value = page.locator('#project-metadata-list .metadata-value');
    await expect(value).toBeFocused();
    await page.keyboard.type(' L');
    await expect(value).toHaveValue('Ada L');
  });

  test('regression_1171_dismiss_by_key_gives_focus_back_to_the_control_before_it', async ({
    page,
  }) => {
    await noticeWhileTyping(page);
    await tabTo(page, '#panel-notice-dismiss');
    await page.keyboard.press('Shift+Tab');
    const before = await focusState(page);
    expect(before).toMatch(/^visible /);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel-notice')).toBeHidden();
    expect(await focusState(page)).toBe(before);
  });

  test('regression_1171_the_scroll_stays_over_a_redraw', async ({ page }) => {
    await openPanel(page, server);
    await projectNamed(page, 'Meta');
    await recordingNamed(page, 'First');
    await page.click('#bc-project');
    const open = page.locator('#recording-list [data-action="open"]');
    await open.focus();
    // The person scrolls on, away from the row.
    await page.evaluate(() => {
      document.body.style.minHeight = '4000px';
      window.scrollTo(0, 1500);
    });
    // Two redraws in a row, by the rename that draws the project again.
    for (const name of ['Meta 2', 'Meta 3']) {
      const before = await open.elementHandle();
      await oncePanelDialog(page, (dialog) => dialog.accept(name));
      await page.evaluate(() => document.getElementById('project-title').click());
      await expect.poll(() => before.evaluate((el) => el.isConnected)).toBe(false);
      await expect(open).toBeFocused();
    }
    expect(await page.evaluate(() => window.scrollY)).toBe(1500);
  });

  test('regression_1171_focus_moved_while_a_control_waits_stays_moved', async ({ page }) => {
    await openPanel(page, server);
    await page.evaluate(() => {
      const button = document.getElementById('btn-new-project');
      button.focus();
      button.disabled = true;
    });
    await page.keyboard.press('Tab');
    const moved = await focusState(page);
    expect(moved).not.toBe('visible btn-new-project');
    await page.evaluate(() => {
      document.getElementById('btn-new-project').disabled = false;
    });
    await page.waitForTimeout(100);
    expect(await focusState(page)).toBe(moved);
  });
});
