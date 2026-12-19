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

const TIMEOUT = 5000;

/** The project every flow records in. */
export const PROJECT = 'Parity';

/** A click on the element `selector` names, as a captured action. */
export const clickOn = (selector) => ({
  type: 'click',
  timestamp: Date.now(),
  element: { selector, text: selector },
});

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
    // Opening a recording discards the actions pending when it opens, the
    // other recording's and its own, so none of them can be committed into
    // the recording now open.
    for (const [label, reopen] of [
      ['another recording', 'B'],
      ['the same recording', 'A'],
    ]) {
      test(`opening ${label} discards the pending actions`, async ({ panel }) => {
        const { page } = panel;
        await createProject(page, PROJECT);
        await createRecording(page, 'B');
        await captureAndCommit(panel, '#b1', 'b1', expect);
        await backToProject(page);
        await createRecording(page, 'A');
        await captureAndCommit(panel, '#a1', 'a1', expect);

        await panel.capture(clickOn('#left-behind'));
        await expect(pendingCount(page)).toHaveText('1');
        await backToProject(page);
        await openRecording(page, reopen);

        await expect(pendingCount(page)).toHaveText('0');
        await page.fill('#narration-input', 'nothing to commit');
        await expect(page.locator('#btn-commit-step')).toBeDisabled();

        await captureAndCommit(panel, '#after-open', `${reopen}2`, expect);
        const last = (await activeSteps(panel, reopen)).at(-1);
        expect(last.actions.map((a) => a.element.selector)).toEqual(['#after-open']);
      });
    }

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
