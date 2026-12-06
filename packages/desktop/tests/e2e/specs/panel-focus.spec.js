/**
 * Focus in the built app's own window: real keys pressed in Docent's window
 * reach the control the panel moved focus to (docent#973), in WebView2 on
 * Windows, which the panel suite (the same frontend in Chromium against a
 * mocked backend) cannot show.
 *
 * The panel's buttons are clicked over the DevTools protocol, so those clicks
 * are not input. The keys are real input from the driver, with scan codes,
 * sent to Docent's window while it is in front. The target is Notepad and
 * "Exclude Docent from capture" stays on, so they are not recorded; the
 * recording's action comes from Notepad.
 */

import {
  test,
  expect,
  bringToFront,
  sendInput,
  pauseCapture,
  APP_PROCESS,
} from '../helpers/desktop.js';

const DOCENT = { window: { process: `${APP_PROCESS}.exe` } };
const NOTEPAD = { window: { process: 'notepad.exe' } };

test('real keys pressed in the new forms and after a commit reach the control focus was moved to', async ({
  app,
  notepad,
}) => {
  const { panel } = app;
  // Before the recording starts: the key that lets the window come to the
  // front is input.
  bringToFront(APP_PROCESS);

  await panel.click('#btn-new-project');
  await expect(panel.locator('#view-new-project')).toBeVisible();
  await expect(panel.locator('#new-project-name'), 'focus after New project').toBeFocused();
  sendInput([DOCENT, { chars: 'Keys', scan: true }, { key: 'enter', scan: true }]);
  await expect(panel.locator('#view-project')).toBeVisible();
  await expect(panel.locator('#project-title')).toHaveText('Keys');
  // Notepad is the target, so Docent's window is not recorded (DCP-14).
  await panel.click('#btn-refresh-apps');
  await expect(panel.locator(`#target-app-select option[value="${notepad.pid}"]`)).toHaveCount(1);
  await panel.selectOption('#target-app-select', String(notepad.pid));

  await panel.click('#btn-new-recording');
  await expect(panel.locator('#view-new-recording')).toBeVisible();
  await expect(panel.locator('#new-recording-name'), 'focus after New recording').toBeFocused();
  // Notepad comes to the front before the recording starts, and its step
  // needs an action, a key pressed there.
  sendInput([DOCENT, { chars: 'Flow', scan: true }]);
  await expect(panel.locator('#new-recording-name')).toHaveValue('Flow');
  bringToFront('notepad');
  await panel.click('#btn-new-recording-create');
  await expect(panel.locator('#btn-toggle-recording')).toContainText('Pause');
  sendInput([NOTEPAD, { key: 'x', scan: true }]);

  // Pause drains every held action into the step (DCP-12).
  await pauseCapture(app);
  // Paused, so the key that brings Docent back to the front is not recorded.
  bringToFront(APP_PROCESS);
  await panel.fill('#narration-input', 'Press x in Notepad');
  await expect(panel.locator('#btn-commit-step')).toBeEnabled();
  await panel.click('#btn-commit-step');
  await expect(panel.locator('#btn-commit-step')).toBeDisabled();
  await expect(panel.locator('#narration-input'), 'focus after Done this step').toBeFocused();
  sendInput([DOCENT, { chars: 'Next', scan: true }]);
  await expect(panel.locator('#narration-input')).toHaveValue('Next');
});
