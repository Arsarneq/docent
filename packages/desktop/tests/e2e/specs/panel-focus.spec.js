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
 *
 * The second test turns that exclusion off and records Docent's own window
 * while the panel moves focus (docent#1171), by itself and as what a real key
 * does: the recording holds the keys and none of the moves.
 */

import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  test,
  expect,
  bringToFront,
  sendInput,
  pauseCapture,
  exportProject,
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

test('focus the panel moves while it records its own window adds nothing to the recording', async ({
  app,
}, testInfo) => {
  const { panel } = app;
  await panel.uncheck('#self-capture-toggle');
  // What the app writes to stderr reaches the test's app.log.
  const appLog = testInfo.outputPath('app.log');
  await expect
    .poll(() => (existsSync(appLog) ? readFileSync(appLog, 'utf8') : ''))
    .toContain('[Docent] Self-capture exclusion OFF');
  await panel.click('#btn-new-project');
  await panel.fill('#new-project-name', 'Focus moves');
  await panel.click('#btn-new-project-create');
  await expect(panel.locator('#view-project')).toBeVisible();
  // Before the recording starts: the key that lets the window come to the
  // front is input.
  bringToFront(APP_PROCESS);
  await panel.click('#btn-new-recording');
  await panel.click('#btn-new-recording-create');
  await expect(panel.locator('#btn-toggle-recording')).toContainText('Pause');
  await expect(panel.locator('#narration-input'), 'focus in the recording').toBeFocused();

  // Each of these moves focus, in the window that is in front and recorded.
  await panel.click('#btn-settings');
  await expect(panel.locator('#btn-settings-back')).toBeFocused();
  await panel.click('#btn-settings-back');
  await expect(panel.locator('#btn-settings')).toBeFocused();
  await panel.click('#recording-metadata-section summary');
  await panel.click('#btn-add-recording-metadata');
  await expect(panel.locator('#recording-metadata-list .metadata-key')).toBeFocused();
  await panel.click('#recording-metadata-list .metadata-remove');
  await expect(panel.locator('#btn-add-recording-metadata')).toBeFocused();

  // Then moves a real key makes: Enter on the gear opens Settings, Enter on
  // Back leaves it. Each key is recorded, and the move it makes is not.
  await panel.focus('#btn-settings');
  sendInput([DOCENT, { key: 'enter', scan: true }]);
  await expect(panel.locator('#btn-settings-back')).toBeFocused();
  sendInput([DOCENT, { key: 'enter', scan: true }]);
  await expect(panel.locator('#btn-settings')).toBeFocused();
  sendInput([DOCENT, { key: 'f9', scan: true }]);
  await pauseCapture(app);
  await panel.fill('#narration-input', 'Open Settings, go back and press F9');
  await expect(
    panel.locator('#btn-commit-step'),
    'the step holds no action: the key pressed in the panel was not captured',
  ).toBeEnabled();
  await panel.click('#btn-commit-step');
  await expect(panel.locator('#btn-commit-step')).toBeDisabled();
  await panel.click('#bc-project');
  await expect(panel.locator('#view-project')).toBeVisible();
  const file = join(app.scratch, 'focus-moves.docent.json');
  const doc = await exportProject(app, file);
  copyFileSync(file, testInfo.outputPath('export.docent.json'));

  expect(doc.recordings).toHaveLength(1);
  expect(doc.recordings[0].steps).toHaveLength(1);
  const { actions } = doc.recordings[0].steps[0];
  const written = actions.map((a) => `${a.type}:${a.key ?? ''}`);
  console.log(`[actions] ${JSON.stringify(written)}`);
  // The window the first key is pressed in may be introduced by a switch.
  if (written[0] === 'context_switch:') written.shift();
  expect(written).toEqual(['key:Enter', 'key:Enter', 'key:F9']);
});
