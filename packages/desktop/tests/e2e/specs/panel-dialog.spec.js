/**
 * The panel's own dialog in the built app: a real click and real keys answer a
 * question while capture runs, and none of it is recorded, since the dialog is
 * part of Docent's own window and "Exclude Docent from capture" stays on.
 *
 * Capture takes every window here, so nothing but the exclusion keeps the
 * input out. Docent's window and Notepad stand one above the other
 * (`helpers/place.ps1`), so a click reaches each without another input to
 * bring it forward. A key pressed in Notepad before the questions is what
 * Clear asks about, and a click and a key there after them show that the same
 * capture still records.
 */

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, sendInput, APP_PROCESS } from '../helpers/desktop.js';
import { commitAndExport } from '../helpers/recording.js';

const helpers = join(dirname(fileURLToPath(import.meta.url)), '..', 'helpers');
const DOCENT = { window: { process: `${APP_PROCESS}.exe` } };
const NOTEPAD = { window: { process: 'notepad.exe' } };

function powershell(args) {
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    encoding: 'utf8',
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  return r.stdout.trim();
}

/** Put a process's window in one half of the screen's left half. */
function place(pid, where) {
  const text = powershell([
    '-File',
    join(helpers, 'place.ps1'),
    '-ProcessId',
    String(pid),
    '-Where',
    where,
  ]);
  const [, left, top, width, height] = text.match(/ at (-?\d+),(-?\d+) (\d+)x(\d+) /).map(Number);
  return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
}

test('a real click and real keys in the panel’s dialog are not recorded, and Enter keeps the step', async ({
  app,
  notepad,
}, testInfo) => {
  const { panel } = app;
  await panel.click('#btn-new-project');
  await panel.fill('#new-project-name', 'Dialog');
  await panel.click('#btn-new-project-create');
  await expect(panel.locator('#view-project')).toBeVisible();
  // Before the recording starts: placing a window is input.
  place(powershell(['-Command', `(Get-Process ${APP_PROCESS}).Id`]), 'top');
  const inNotepad = place(notepad.pid, 'bottom');
  await panel.click('#btn-new-recording');
  await panel.click('#btn-new-recording-create');
  await expect(panel.locator('#btn-toggle-recording')).toContainText('Pause');
  sendInput([NOTEPAD, { key: 'x', scan: true }]);

  const clear = panel.locator('#btn-clear-step, #btn-clear-step-simple').filter({ visible: true });
  const dialog = panel.locator('#panel-dialog');
  // The click first: it brings Docent to the front, where the keys then go.
  for (const answer of [
    { click: { id: 'panel-dialog-cancel' } },
    { key: 'enter', scan: true },
    { key: 'esc', scan: true },
  ]) {
    await clear.click();
    await expect(dialog).toBeVisible();
    // A destructive question starts on Cancel, so Enter keeps the step.
    await expect(panel.locator('#panel-dialog-cancel')).toBeFocused();
    sendInput([DOCENT, answer]);
    await expect(dialog).toBeHidden();
  }
  sendInput([NOTEPAD, { click: inNotepad }, { key: 'y', scan: true }]);

  const { actions } = await commitAndExport(app, 'Press x and y in Notepad', testInfo);
  expect(
    actions.filter((a) => a.key === 'Enter' || a.key === 'Escape'),
    'no key pressed in the dialog is in the step',
  ).toEqual([]);
  expect(
    actions.filter((a) => a.type === 'click'),
    'the one click is the one in Notepad, not the one on Cancel',
  ).toHaveLength(1);
  const typed = actions.filter((a) => a.type === 'type' || a.type === 'key');
  expect(typed.length, 'the x is kept, and the y shows the capture still records').toBe(2);
});
