/**
 * The panel's own dialog in the built app: real keys and a real click answer a
 * question while capture runs, and none of it is recorded, since the dialog is
 * part of Docent's own window and "Exclude Docent from capture" stays on.
 *
 * Capture takes every window here, so nothing but the exclusion keeps the
 * input out. The step's one action is a key pressed in Notepad first: it is
 * what the Clear question is about.
 */

import {
  test,
  expect,
  bringToFront,
  sendInput,
  pauseCapture,
  APP_PROCESS,
} from '../helpers/desktop.js';
import { commitAndExport } from '../helpers/recording.js';

const DOCENT = { window: { process: `${APP_PROCESS}.exe` } };
const NOTEPAD = { window: { process: 'notepad.exe' } };

test('real keys and a real click in the panel’s dialog are not recorded, and Enter keeps the step', async ({
  app,
  notepad,
}, testInfo) => {
  const { panel } = app;
  expect(notepad.pid).toBeGreaterThan(0);
  bringToFront(APP_PROCESS);
  await panel.click('#btn-new-project');
  await panel.fill('#new-project-name', 'Dialog');
  await panel.click('#btn-new-project-create');
  await expect(panel.locator('#view-project')).toBeVisible();
  // Before the recording starts: the key that lets a window come to the front
  // is input.
  bringToFront('notepad');
  await panel.click('#btn-new-recording');
  await panel.click('#btn-new-recording-create');
  await expect(panel.locator('#btn-toggle-recording')).toContainText('Pause');
  sendInput([NOTEPAD, { key: 'x', scan: true }]);

  // Docent comes to the front while paused, then records again.
  await pauseCapture(app);
  bringToFront(APP_PROCESS);
  await panel.click('#btn-toggle-recording');
  await expect(panel.locator('#btn-toggle-recording')).toContainText('Pause');

  const clear = panel.locator('#btn-clear-step, #btn-clear-step-simple').filter({ visible: true });
  const dialog = panel.locator('#panel-dialog');
  for (const answer of [
    { key: 'enter', scan: true },
    { key: 'esc', scan: true },
    { click: { id: 'panel-dialog-cancel' } },
  ]) {
    await clear.click();
    await expect(dialog).toBeVisible();
    // A destructive question starts on Cancel, so Enter keeps the step.
    await expect(panel.locator('#panel-dialog-cancel')).toBeFocused();
    sendInput([DOCENT, answer]);
    await expect(dialog).toBeHidden();
  }

  const { actions } = await commitAndExport(app, 'Press x in Notepad', testInfo);
  const pressed = actions.filter((a) => a.type === 'key' || a.type === 'click');
  expect(
    pressed.filter((a) => a.key === 'Enter' || a.key === 'Escape' || a.type === 'click'),
    'nothing done in the dialog is in the step',
  ).toEqual([]);
  expect(
    actions.filter((a) => (a.type === 'type' && a.value === 'x') || a.key === 'x'),
    'the x typed in Notepad is still in the step',
  ).toHaveLength(1);
});
