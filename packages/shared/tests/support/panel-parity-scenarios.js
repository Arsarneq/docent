/**
 * Panel parity scenarios: one set of panel flows driven through both panels.
 *
 * The extension side panel and the desktop panel share their views
 * (`packages/shared/views/`), so a flow is the same clicks on both. What
 * differs is how a panel is opened, how a captured action reaches it and
 * where its saved state is read. Each suite supplies those as a `panel`
 * fixture of its own runner's `test`: a panel open on the projects list, as
 * `{ page, capture, savedRecording }`:
 *
 * - `page` is the panel's page.
 * - `capture(action)` makes one captured action arrive as pending.
 * - `savedRecording(projectName, recordingName)` resolves with the recording
 *   as the platform has saved it.
 *
 * Both suites call `definePanelParityScenarios` with that `test` and their
 * runner's `expect`, so a scenario added here runs on both panels:
 * `packages/extension/tests/e2e/specs/panel-parity.spec.js` and
 * `packages/desktop/tests/integration/panel-parity-desktop.spec.js`.
 */

import { resolveActiveSteps } from '../../lib/session.js';
import { oncePanelDialog } from './panel-dialog-events.js';

const TIMEOUT = 5000;

/** The project every flow records in. */
export const PROJECT = 'Parity';

/** A click on the element `selector` names, as a captured action. */
export const clickOn = (selector) => ({
  type: 'click',
  timestamp: Date.now(),
  element: { selector, text: selector },
});

/** Answer the next question OK, asked in the panel's own dialog or in a box of the platform. */
async function answerOk(page) {
  page.once('dialog', (dialog) => dialog.accept());
  await oncePanelDialog(page, (dialog) => dialog.accept());
}

async function showing(page, view) {
  await page.waitForSelector(`#view-${view}:not(.hidden)`, { timeout: TIMEOUT });
}

export async function createProject(page, name) {
  await page.click('#btn-new-project');
  await showing(page, 'new-project');
  await page.fill('#new-project-name', name);
  await page.click('#btn-new-project-create');
  await showing(page, 'project');
}

export async function createRecording(page, name) {
  await page.click('#btn-new-recording');
  await showing(page, 'new-recording');
  await page.fill('#new-recording-name', name);
  await page.click('#btn-new-recording-create');
  await showing(page, 'recording');
}

async function openRecording(page, name) {
  await page
    .locator('#recording-list li', { hasText: name })
    .locator('[data-action="open"]')
    .first()
    .click();
  await showing(page, 'recording');
}

async function backToProject(page) {
  await page.click('#bc-project');
  await showing(page, 'project');
}

/**
 * Capture one click and commit it as a step with `narration`.
 *
 * @param {object} panel The suite's `panel` fixture.
 * @param {string} selector What the click names.
 * @param {string} narration The step's narration.
 * @param {Function} expect The calling runner's `expect`.
 */
export async function captureAndCommit({ page, capture }, selector, narration, expect) {
  const count = page.locator('#pending-action-count');
  await capture(clickOn(selector));
  await expect(count).not.toHaveText('0');
  await page.fill('#narration-input', narration);
  await page.click('#btn-commit-step');
  await expect(page.locator('.step-narration', { hasText: narration })).toHaveCount(1);
  await expect(count).toHaveText('0');
}

/**
 * Define the parity scenarios on a runner.
 *
 * @param {object} runner `{ test, expect }` of the calling Playwright suite,
 *   its `test` carrying the `panel` fixture.
 */
export function definePanelParityScenarios({ test, expect }) {
  const pendingCount = (page) => page.locator('#pending-action-count');

  async function activeSteps(panel, recordingName) {
    const recording = await panel.savedRecording(PROJECT, recordingName);
    return resolveActiveSteps(recording);
  }

  test.describe('Panel parity', () => {
    // Captured actions stay with the recording they were captured in until the
    // person commits or clears them: opening a recording, another one or the
    // same, takes none of them away and gives none of them to another recording.
    test('captured actions wait in their recording while another is worked on', async ({
      panel,
    }) => {
      const { page } = panel;
      await createProject(page, PROJECT);
      await createRecording(page, 'B');
      await captureAndCommit(panel, '#b1', 'b1', expect);
      await backToProject(page);
      await createRecording(page, 'A');
      await captureAndCommit(panel, '#a1', 'a1', expect);
      await panel.capture(clickOn('#left-behind'));
      await expect(pendingCount(page)).toHaveText('1');

      // The project view says which recording holds them.
      await backToProject(page);
      const row = (name) => page.locator('#recording-list li', { hasText: name });
      await expect(row('A')).toContainText('1 captured action in no step');
      await expect(row('B')).not.toContainText('in no step');

      // The other recording has none of them, on the screen or in its step.
      await openRecording(page, 'B');
      await expect(pendingCount(page)).toHaveText('0');
      await expect(page.locator('#pending-actions-note')).toBeHidden();
      await captureAndCommit(panel, '#after-open', 'b2', expect);
      const b = (await activeSteps(panel, 'B')).at(-1);
      expect(b.actions.map((a) => a.element.selector)).toEqual(['#after-open']);

      // Back in their own recording the person sees them before any new one
      // joins them, and the step takes them all, in order.
      await backToProject(page);
      await openRecording(page, 'A');
      await expect(pendingCount(page)).toHaveText('1');
      await expect(page.locator('#pending-actions-note')).toContainText(
        '1 action captured earlier',
      );
      await panel.capture(clickOn('#joins'));
      await expect(pendingCount(page)).toHaveText('2');
      await page.fill('#narration-input', 'a2');
      await page.click('#btn-commit-step');
      await expect(pendingCount(page)).toHaveText('0');
      await expect(page.locator('#pending-actions-note')).toBeHidden();
      const a = (await activeSteps(panel, 'A')).at(-1);
      expect(a.actions.map((x) => x.element.selector)).toEqual(['#left-behind', '#joins']);
      await backToProject(page);
      await expect(row('A')).not.toContainText('in no step');
    });

    test('opening the same recording again keeps its captured actions, and Clear removes them', async ({
      panel,
    }) => {
      const { page } = panel;
      await createProject(page, PROJECT);
      await createRecording(page, 'A');
      await captureAndCommit(panel, '#a1', 'a1', expect);
      await panel.capture(clickOn('#left-behind'));
      await expect(pendingCount(page)).toHaveText('1');
      await backToProject(page);
      await openRecording(page, 'A');

      await expect(pendingCount(page)).toHaveText('1');
      await expect(page.locator('#pending-actions-note')).toBeVisible();
      await answerOk(page);
      await page.click('#btn-clear-step');
      await expect(pendingCount(page)).toHaveText('0');
      await expect(page.locator('#pending-actions-note')).toBeHidden();
      await captureAndCommit(panel, '#after-clear', 'a2', expect);
      const last = (await activeSteps(panel, 'A')).at(-1);
      expect(last.actions.map((x) => x.element.selector)).toEqual(['#after-clear']);
    });

    // A re-record's take is the step's own: actions already waiting for the
    // next step are neither in it nor lost with it.
    for (const end of ['commit', 'cancel', 'Clear and cancel']) {
      test(`actions waiting when a re-record starts are back after its ${end}`, async ({
        panel,
      }) => {
        const { page } = panel;
        await createProject(page, PROJECT);
        await createRecording(page, 'W');
        await captureAndCommit(panel, '#w1', 'w1', expect);
        await panel.capture(clickOn('#waiting'));
        await expect(pendingCount(page)).toHaveText('1');

        await page.locator('.step-item').first().locator('[data-action="edit"]').click();
        await expect(page.locator('#rerecord-banner')).toBeVisible();
        await expect(pendingCount(page)).toHaveText('0');
        await panel.capture(clickOn('#take'));
        await expect(pendingCount(page)).toHaveText('1');
        if (end === 'commit') {
          await page.fill('#narration-input', 'w1 again');
          await page.click('#btn-commit-step');
        } else {
          if (end !== 'cancel') {
            await answerOk(page);
            await page.click('#btn-clear-step');
            await expect(pendingCount(page)).toHaveText('0');
          }
          await page.click('#btn-rerecord-cancel');
        }
        await expect(page.locator('#rerecord-banner')).toBeHidden();
        await expect(page.locator('#pending-action-list')).toContainText('#waiting');
        await expect(pendingCount(page)).toHaveText('1');

        await page.fill('#narration-input', 'w2');
        await page.click('#btn-commit-step');
        await expect(pendingCount(page)).toHaveText('0');
        const steps = await activeSteps(panel, 'W');
        expect(steps.map((s) => s.actions.map((x) => x.element.selector))).toEqual([
          [end === 'commit' ? '#take' : '#w1'],
          ['#waiting'],
        ]);
      });
    }

    // Re-recording another step cancels the re-record that is open: its take
    // goes, and the actions waiting for the next step still wait.
    test('re-recording another step while a re-record is open keeps the actions waiting', async ({
      panel,
    }) => {
      const { page } = panel;
      await createProject(page, PROJECT);
      await createRecording(page, 'T');
      await captureAndCommit(panel, '#t1', 't1', expect);
      await captureAndCommit(panel, '#t2', 't2', expect);
      await panel.capture(clickOn('#waiting'));
      await expect(pendingCount(page)).toHaveText('1');

      // Twice in a row, as a double-click presses it.
      const redo = (n) => page.locator('.step-item').nth(n).locator('[data-action="edit"]');
      await redo(0).dblclick();
      await expect(page.locator('#rerecord-banner-text')).toContainText('t1');
      await expect(page.locator('#recording-badge')).toHaveText('Recording');
      await panel.capture(clickOn('#dropped-take'));
      await expect(pendingCount(page)).toHaveText('1');
      await redo(1).click();
      await expect(page.locator('#rerecord-banner-text')).toContainText('t2');
      await expect(pendingCount(page)).toHaveText('0');
      await expect(page.locator('#recording-badge')).toHaveText('Recording');
      await panel.capture(clickOn('#t2-again'));
      await expect(pendingCount(page)).toHaveText('1');
      await page.fill('#narration-input', 't2 again');
      await page.click('#btn-commit-step');
      await expect(page.locator('#rerecord-banner')).toBeHidden();
      await expect(pendingCount(page)).toHaveText('1');
      await page.fill('#narration-input', 't3');
      await page.click('#btn-commit-step');
      await expect(pendingCount(page)).toHaveText('0');
      const steps = await activeSteps(panel, 'T');
      expect(steps.map((s) => s.actions.map((x) => x.element.selector))).toEqual([
        ['#t1'],
        ['#t2-again'],
        ['#waiting'],
      ]);
    });

    // docent#1128: the live list numbers its rows in order, as the step's
    // detail view numbers the same actions once committed.
    test('regression_1128_the_live_list_numbers_its_rows_in_order', async ({ panel }) => {
      const { page } = panel;
      await createProject(page, PROJECT);
      await createRecording(page, 'N');
      for (const selector of ['#n1', '#n2', '#n3']) {
        await panel.capture(clickOn(selector));
      }
      await expect(pendingCount(page)).toHaveText('3');
      const numbers = page.locator('#pending-action-list .step-detail-index');
      await expect(numbers).toHaveText(['1', '2', '3']);

      // The next step's list starts again at 1.
      await page.fill('#narration-input', 'n');
      await page.click('#btn-commit-step');
      await expect(pendingCount(page)).toHaveText('0');
      await panel.capture(clickOn('#n4'));
      await expect(numbers).toHaveText(['1']);
    });

    // A re-recorded step keeps its number and its place in the list.
    test('a re-recorded step keeps its place', async ({ panel }) => {
      const { page } = panel;
      await createProject(page, PROJECT);
      await createRecording(page, 'R');
      await captureAndCommit(panel, '#s1', 's1', expect);
      await captureAndCommit(panel, '#s2', 's2', expect);
      await captureAndCommit(panel, '#s3', 's3', expect);

      await page.locator('.step-item').nth(1).locator('[data-action="edit"]').click();
      await expect(page.locator('#rerecord-banner')).toBeVisible();
      await captureAndCommit(panel, '#s2-again', 's2 again', expect);
      await expect(page.locator('#rerecord-banner')).toBeHidden();

      await expect(page.locator('.step-narration')).toHaveText(['s1', 's2 again', 's3']);
      const steps = await activeSteps(panel, 'R');
      expect(steps.map((s) => [s.step_number, s.narration])).toEqual([
        [1, 's1'],
        [2, 's2 again'],
        [3, 's3'],
      ]);
    });

    // Cancelling a re-record discards what it captured: the next step holds
    // only what was captured after the cancel.
    test('a cancelled re-record discards what it captured', async ({ panel }) => {
      const { page } = panel;
      await createProject(page, PROJECT);
      await createRecording(page, 'C');
      await captureAndCommit(panel, '#c1', 'c1', expect);

      await page.locator('.step-item').first().locator('[data-action="edit"]').click();
      await expect(page.locator('#rerecord-banner')).toBeVisible();
      await panel.capture(clickOn('#during-rerecord'));
      await expect(pendingCount(page)).toHaveText('1');
      await page.click('#btn-rerecord-cancel');
      await expect(page.locator('#rerecord-banner')).toBeHidden();

      await expect(pendingCount(page)).toHaveText('0');
      await page.fill('#narration-input', 'nothing to commit');
      await expect(page.locator('#btn-commit-step')).toBeDisabled();

      await captureAndCommit(panel, '#after-cancel', 'c2', expect);
      const steps = await activeSteps(panel, 'C');
      expect(steps.map((s) => s.narration)).toEqual(['c1', 'c2']);
      expect(steps[1].actions.map((a) => a.element.selector)).toEqual(['#after-cancel']);
    });
  });
}
