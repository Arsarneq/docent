/**
 * The route the desktop suite drives the app by, checked step by step on the
 * machine it runs on, before any test relies on it:
 *
 * - the release build starts, and its panel answers as a page over WebView2's
 *   DevTools port, through its own handlers and the real backend
 * - real keys from the driver reach another program (Notepad) and its save
 *   dialog: the file the dialog writes holds exactly what was typed
 * - the panel's Export opens the app's own save dialog, the driver types a
 *   path into it, and the file written is the panel's export of the project
 *   (`docent_format` stamp, the project's name)
 *
 * Nothing is recorded here. A red test names the step of the route this
 * machine does not give.
 */

import { join } from 'node:path';
import {
  test,
  expect,
  bringToFront,
  sendInput,
  readWhenWritten,
  exportProject,
  panelStarted,
} from '../helpers/desktop.js';

test('the built app starts and its panel shows the projects view', async ({ app }) => {
  await expect(app.panel.locator('#view-projects')).toBeVisible();
});

// docent#1085: the fixture handed the panel over while its startup still ran,
// and the startup's last step, drawing the projects list, took the panel back
// from the project view a test had already opened. Read once, without a retry,
// as soon as the fixture hands the panel over. Without the fixture's wait this
// fails only on a launch whose startup outlasts the handover, so it guards the
// wait on some runs, not on every run.
test('regression_1085_the_panel_has_finished_starting_up_when_the_fixture_hands_it_over', async ({
  app,
}) => {
  expect(await app.panel.evaluate(panelStarted), 'the projects list is drawn').toBe(true);
});

test('keys typed into Notepad land in the file its save dialog writes', async ({
  notepad,
  scratch,
}) => {
  expect(notepad.pid).toBeTruthy();
  const file = join(scratch, 'typed.txt');
  bringToFront('notepad');
  sendInput([{ window: { process: 'notepad.exe' } }, { chars: 'keep aa' }, { key: 'ctrl+s' }]);
  bringToFront('notepad', { dialog: true });
  sendInput([{ window: { process: 'notepad.exe' } }, { chars: file }, { key: 'enter' }]);
  expect((await readWhenWritten(file)).replace(/^\uFEFF/, '')).toBe('keep aa');
});

test("the panel's Export writes the project through the app's save dialog", async ({ app }) => {
  const { panel } = app;
  const file = join(app.scratch, 'probe.docent.json');

  await panel.click('#btn-new-project');
  await panel.fill('#new-project-name', 'Route probe');
  await panel.click('#btn-new-project-create');
  await expect(panel.locator('#view-project')).toBeVisible();

  const exported = await exportProject(app, file);
  expect(exported.docent_format).toBeTruthy();
  expect(exported.project.name).toBe('Route probe');
});
