/**
 * Desktop E2E — leaving a re-record discards what its capture stop drains
 *
 * Every capture stop drains the backend's held actions, and those action
 * events travel apart from the stop command's result with no ordering between
 * them (DCP-2). So an action the re-record captured can reach the panel AFTER
 * `stop_capture` has answered. This spec's `stop_capture` models that: it
 * answers a real barrier report at once and delivers one queued drained action
 * and then the matching `barrier_complete` sentinel a moment later, on the
 * `capture:action` stream. Leaving a re-record through a breadcrumb must still
 * discard that action, so it never becomes a pending action of the recording
 * opened next (the desktop side of docent#666).
 */

import { test, expect } from './coverage-fixture.js';
import {
  fireCaptureActions,
  installTauriMockServer,
  invokedCommands,
  openPanel,
  seedRecordedStep,
} from './tauri-mock-fixture.js';

// Each stop answers a fresh barrier id, then delivers what a test queued in
// `window.__drainOnNextStop` (if anything) and the sentinel for that id. Page
// globals are reached only inside the function, as the fixture requires.
const server = installTauriMockServer({
  overrides: {
    stop_capture: `() => {
      const id = (window.__stopBarrierId = (window.__stopBarrierId ?? 100) + 1);
      const drained = window.__drainOnNextStop ?? null;
      window.__drainOnNextStop = null;
      setTimeout(() => {
        const handler = window.__TAURI__._listeners['capture:action'];
        if (drained) handler({ payload: drained });
        handler({ payload: { type: 'barrier_complete', barrier_id: id } });
      }, 50);
      return { barrier_id: id, wedged_workers: 0, completion: 'marker_ordered' };
    }`,
  },
});

const click = (text) => ({
  type: 'click',
  capture_mode: 'accessibility',
  context_id: 1,
  element: { text, tag: 'Button', selector: '#btn' },
});

test.describe('Desktop Re-record — leaving drains before it discards', () => {
  for (const [label, crumb, reopenProject] of [
    ['project breadcrumb', '#bc-project', false],
    ['Projects breadcrumb', '#bc-projects', true],
  ]) {
    test(`an action drained by the ${label}'s stop is discarded with the re-record`, async ({
      page,
    }) => {
      await openPanel(page, server);
      await seedRecordedStep(page, {
        project: 'P',
        recording: 'A',
        actions: [click('a')],
        narration: 'a1',
      });
      await page.click('#bc-project');
      await page.waitForSelector('#view-project:not(.hidden)');
      await seedRecordedStep(page, {
        project: null,
        recording: 'B',
        actions: [click('b')],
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

      // The re-record's typing is still held in the backend when the person
      // leaves: the breadcrumb's stop drains it, after its result.
      await page.evaluate(
        (drained) => {
          window.__drainOnNextStop = drained;
        },
        { ...click('held for the re-record'), timestamp: Date.now() },
      );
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
      // Past the drain's delivery, whichever order the panel took.
      await page.waitForTimeout(300);
      await expect(page.locator('#recording-list')).not.toContainText('in no step');

      await openRecordingNamed('B');
      await page.waitForSelector('#view-recording:not(.hidden)');
      await page.fill('#narration-input', 'b1');
      await expect(page.locator('#btn-commit-step')).toBeDisabled();
    });
  }

  // Regression: #1125 — a re-record opened while recording stopped the
  // capture without waiting for what the stop drains and cleared at once, so
  // the typing still open in the step left arrived after the clear and became
  // the re-record's first action, in a window only discarded actions had
  // introduced. It belongs to the step the person was on, and is there again
  // once the re-record ends.
  // https://github.com/Arsarneq/docent/issues/1125
  test('regression_1125_what_the_stop_drains_at_a_re_record_start_waits_for_the_next_step', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [click('a')],
      narration: 'a1',
    });
    await expect(page.locator('#recording-badge')).toHaveText('Recording');
    await page.evaluate(
      (drained) => {
        window.__drainOnNextStop = drained;
      },
      { ...click('held in the step left'), timestamp: Date.now() },
    );
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    // Past the drain's delivery, whichever order the panel took.
    await page.waitForTimeout(300);

    await expect(page.locator('#pending-action-count')).toHaveText('0');
    await page.click('#btn-rerecord-cancel');
    await expect(page.locator('#rerecord-banner')).toBeHidden();
    await expect(page.locator('#pending-action-count')).toHaveText('1');
    await expect(page.locator('#pending-action-list')).toContainText('held in the step left');
  });

  test('an action drained by the stop on the way out of a recording waits in that recording', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [click('a')],
      narration: 'a1',
    });
    await page.evaluate(
      (drained) => {
        window.__drainOnNextStop = drained;
      },
      { ...click('held on leaving'), timestamp: Date.now() },
    );
    await page.click('#bc-project');
    await page.waitForSelector('#view-project:not(.hidden)');
    await expect(page.locator('#recording-list')).toContainText('1 captured action in no step');
  });

  // The backend numbers each capture's actions from the start. Pause ends a
  // capture as every other stop does, so the actions of the next one follow
  // those already waiting.
  test('actions captured after a pause follow the ones captured before it', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [click('a')],
      narration: 'a1',
    });
    const captured = (text, seq) => ({ ...click(text), timestamp: Date.now(), sequence_id: seq });
    await fireCaptureActions(page, [captured('before 1', 1), captured('before 2', 2)]);
    await expect(page.locator('#pending-action-count')).toHaveText('2');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Paused');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Recording');
    await fireCaptureActions(page, [captured('after', 1)]);
    await expect(page.locator('#pending-action-list li')).toContainText([
      'before 1',
      'before 2',
      'after',
    ]);
  });

  // Cancel on a re-record opened while paused ends its capture: the stop's
  // drained action arrives after the stop's result, and is discarded with the
  // re-record all the same.
  test('an action drained by the stop Cancel makes is discarded with the re-record', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [click('a')],
      narration: 'a1',
    });
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Paused');
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();

    await page.evaluate(
      (drained) => {
        window.__drainOnNextStop = drained;
      },
      { ...click('held for the re-record'), timestamp: Date.now() },
    );
    await page.click('#btn-rerecord-cancel');
    await expect(page.locator('#rerecord-banner')).toBeHidden();
    // Past the drain's delivery, whichever order the panel took.
    await page.waitForTimeout(300);

    await expect(page.locator('#pending-action-count')).toHaveText('0');
    await page.fill('#narration-input', 'a2');
    await expect(page.locator('#btn-commit-step')).toBeDisabled();
  });

  // A re-record paused before Cancel has no capture to drain: Cancel still
  // stops capture, and the re-record's actions are discarded.
  test('Cancel on a re-record paused before it discards what it captured', async ({ page }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [click('a')],
      narration: 'a1',
    });
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Paused');
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();
    await fireCaptureActions(page, [{ ...click('during'), timestamp: Date.now() }]);
    await expect(page.locator('#pending-action-count')).toHaveText('1');
    await page.click('#btn-toggle-recording');
    await expect(page.locator('#recording-badge')).toHaveText('Paused');

    const stopsBefore = (await invokedCommands(page)).filter((c) => c === 'stop_capture').length;
    await page.click('#btn-rerecord-cancel');
    await expect(page.locator('#rerecord-banner')).toBeHidden();

    const stops = (await invokedCommands(page)).filter((c) => c === 'stop_capture').length;
    expect(stops).toBe(stopsBefore + 1);
    await expect(page.locator('#pending-action-count')).toHaveText('0');
    await page.fill('#narration-input', 'a2');
    await expect(page.locator('#btn-commit-step')).toBeDisabled();
  });
  // Regression: #980 — Cancel on a re-record opened while recording left the
  // capture running and cleared at once, so what the capture still held (typing
  // open in its field) arrived after the clear and became a pending action of
  // the next step.
  // https://github.com/Arsarneq/docent/issues/980
  test('regression_980_what_the_capture_still_holds_at_cancel_does_not_land_in_the_next_step', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'P',
      recording: 'A',
      actions: [click('a')],
      narration: 'a1',
    });
    await expect(page.locator('#recording-badge')).toHaveText('Recording');
    await page.locator('[data-action="edit"]').first().click();
    await expect(page.locator('#rerecord-banner')).toBeVisible();

    await page.evaluate(
      (drained) => {
        window.__drainOnNextStop = drained;
      },
      { ...click('held for the re-record'), timestamp: Date.now() },
    );
    const before = await invokedCommands(page);
    await page.click('#btn-rerecord-cancel');
    await expect(page.locator('#rerecord-banner')).toBeHidden();
    // Past the drain's delivery, whichever order the panel took.
    await page.waitForTimeout(300);

    // The capture was ended, so what it held was drained and discarded, and it
    // runs again as the recording's own.
    const since = (await invokedCommands(page)).slice(before.length);
    expect(since.filter((c) => c === 'stop_capture' || c === 'start_capture')).toEqual([
      'stop_capture',
      'start_capture',
    ]);
    await expect(page.locator('#recording-badge')).toHaveText('Recording');
    await expect(page.locator('#pending-action-count')).toHaveText('0');
    await page.fill('#narration-input', 'a2');
    await expect(page.locator('#btn-commit-step')).toBeDisabled();
  });
});
