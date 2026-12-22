/**
 * Desktop Panel: a stop that is still running
 *
 * A stop of the capture, on Pause or inside a step commit, waits for the
 * capture's workers and can take seconds. This spec holds `stop_capture`
 * open, as a worker that does not answer does, and asserts what the panel
 * does meanwhile:
 *
 * - a Pause pressed while a commit's stop runs is not lost: the panel shows
 *   it at once, the commit does not start the capture again, and the
 *   recording ends up paused;
 * - a second press of Pause, or a commit, while a stop runs starts no second
 *   stop and no capture, and the panel shows that it is working.
 *
 * It drives the real frontend against the suite's shared Tauri mock with one
 * override: `stop_capture` answers only when the test releases it.
 */

import { test, expect } from './coverage-fixture.js';
import {
  clearInvokes,
  installTauriMockServer,
  invokedCommands,
  openPanel,
  seedRecordedStep,
} from './tauri-mock-fixture.js';

const server = installTauriMockServer({
  overrides: {
    stop_capture: `() => new Promise((resolve) => {
      window.__heldStops = window.__heldStops || [];
      window.__heldStops.push(() => resolve({ barrier_id: 0, wedged_workers: 0, completion: 'not_run' }));
    })`,
  },
});

const releaseStops = (page) =>
  page.evaluate(() => {
    const held = window.__heldStops || [];
    window.__heldStops = [];
    held.forEach((release) => release());
  });

const count = (commands, name) => commands.filter((cmd) => cmd === name).length;

const clickAction = (text) => ({
  type: 'click',
  timestamp: Date.now(),
  capture_mode: 'accessibility',
  context_id: 1,
  element: { text, tag: 'Button' },
});

async function recordingWithOneAction(page) {
  await openPanel(page, server);
  await seedRecordedStep(page, {
    project: 'Stops',
    recording: 'Rec',
    actions: [clickAction('First')],
    narration: null,
  });
  await expect(page.locator('#recording-badge')).toHaveText(/Recording/);
  await page.fill('#narration-input', 'A step');
  await expect(page.locator('#btn-commit-step')).toBeEnabled();
  await clearInvokes(page);
}

test.describe('Desktop Panel: a stop that is still running', () => {
  test('a Pause pressed while a commit stops the capture leaves the recording paused', async ({
    page,
  }) => {
    await recordingWithOneAction(page);
    const badge = page.locator('#recording-badge');
    const toggle = page.locator('#btn-toggle-recording');
    const commit = page.locator('#btn-commit-step');

    await commit.click();
    await expect(commit).toHaveAttribute('aria-busy', 'true');

    // The press is shown at once, while the commit's stop still runs.
    await toggle.click();
    await expect(badge).toHaveText('Pausing…');
    await expect(toggle).toHaveAttribute('aria-busy', 'true');
    await expect(toggle).toBeDisabled();
    expect(count(await invokedCommands(page), 'stop_capture')).toBe(1);

    await releaseStops(page);
    await expect(page.locator('.step-item')).toHaveCount(1);
    await expect(badge).toHaveText('Paused');
    await expect(toggle).toContainText('Resume');
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toHaveAttribute('aria-busy', 'true');
    await expect(commit).not.toHaveAttribute('aria-busy', 'true');

    // The commit did not start the capture again, and no second stop ran.
    await page.waitForTimeout(300);
    const commands = await invokedCommands(page);
    expect(count(commands, 'start_capture')).toBe(0);
    expect(count(commands, 'stop_capture')).toBe(1);

    // Resume starts it.
    await toggle.click();
    await expect(badge).toHaveText(/Recording/);
    expect(count(await invokedCommands(page), 'start_capture')).toBe(1);
  });

  test('a second press while a Pause stops the capture starts nothing, and the panel shows it is working', async ({
    page,
  }) => {
    await recordingWithOneAction(page);
    const badge = page.locator('#recording-badge');
    const toggle = page.locator('#btn-toggle-recording');
    const commit = page.locator('#btn-commit-step');

    await toggle.click();
    await expect(badge).toHaveText('Pausing…');
    await expect(toggle).toHaveAttribute('aria-busy', 'true');
    await expect(toggle).toBeDisabled();
    await expect(commit).toBeDisabled();

    // Presses made anyway, as a click already on its way would be.
    await toggle.dispatchEvent('click');
    await commit.dispatchEvent('click');
    await page.waitForTimeout(300);
    const during = await invokedCommands(page);
    expect(count(during, 'stop_capture')).toBe(1);
    expect(count(during, 'start_capture')).toBe(0);
    expect(count(during, 'commit_barrier')).toBe(0);
    await expect(page.locator('.step-item')).toHaveCount(0);

    await releaseStops(page);
    await expect(badge).toHaveText('Paused');
    await expect(toggle).toContainText('Resume');
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toHaveAttribute('aria-busy', 'true');
    await expect(commit).toBeEnabled();
  });

  test('a second commit while a commit stops the capture starts no second stop', async ({
    page,
  }) => {
    await recordingWithOneAction(page);
    const commit = page.locator('#btn-commit-step');

    await commit.click();
    await expect(commit).toHaveAttribute('aria-busy', 'true');
    await commit.dispatchEvent('click');
    await page.waitForTimeout(300);
    expect(count(await invokedCommands(page), 'stop_capture')).toBe(1);

    await releaseStops(page);
    await expect(page.locator('.step-item')).toHaveCount(1);
    await expect(page.locator('#recording-badge')).toHaveText(/Recording/);
    const commands = await invokedCommands(page);
    expect(count(commands, 'stop_capture')).toBe(1);
    expect(count(commands, 'start_capture')).toBe(1);
  });
});
