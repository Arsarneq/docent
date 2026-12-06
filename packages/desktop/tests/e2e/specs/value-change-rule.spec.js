/**
 * A value change the program makes: written as a `type` only with a key in
 * its window in the second before it.
 *
 * DCP-7 takes a value change (EVENT_OBJECT_VALUECHANGE) only where keyboard
 * input in the same root window comes before it within the correlation
 * window, one second; DCP-13 states what follows for a paste chosen from a
 * menu with the mouse. The window here is the suite's own value window
 * (helpers/value-window.ps1), which sets its text box's value a set time after
 * F6, so the two tests differ only in that time: 200 ms, inside the second,
 * where the change is written, and 1800 ms, past it, where it is not. The
 * first test is the second's positive control: it shows that the window's
 * change reaches the app and is written when the rule lets it, so the
 * missing `type` in the second comes from the rule.
 *
 * Input is real: F6 by its scan code through the input driver, sent once the
 * window answers (helpers/answers.ps1).
 */

import { test, expect, bringToFront, sendInput, waitUntilAnswering } from '../helpers/desktop.js';
import {
  expectKey,
  expectType,
  expectLintClean,
  startRecording,
  commitAndExport,
} from '../helpers/recording.js';
import { VALUE_WINDOW_PROCESS } from '../helpers/value-window.js';

const WINDOW = { window: { process: `${VALUE_WINDOW_PROCESS}.exe` } };

/** Records F6 in the value window, waits `waitMs`, and returns the step's actions and file. */
async function recordF6(app, valueWindow, delayMs, waitMs, testInfo) {
  // Waits for the window to open and come to the front, before the
  // recording starts, since bringing it there may send a key.
  bringToFront(VALUE_WINDOW_PROCESS);
  // A window still starting answers a key seconds late, and its change then
  // comes after the step is committed (docent#983): wait until it answers.
  console.log(
    `[answers] ${VALUE_WINDOW_PROCESS} after ${waitUntilAnswering(VALUE_WINDOW_PROCESS)} ms`,
  );
  await startRecording(app.panel, valueWindow, `Value ${delayMs}`, VALUE_WINDOW_PROCESS);
  sendInput([WINDOW, { key: 'f6', scan: true }, { wait: waitMs }]);
  return commitAndExport(
    app,
    `Press F6 and let the window set its text after ${delayMs} ms`,
    testInfo,
  );
}

test.describe('within the second', () => {
  test.use({ valueWindowDelayMs: 200 });
  test('a value the program sets 200 ms after a key in its window is written as a type', async ({
    app,
    valueWindow,
  }, testInfo) => {
    const { file, actions } = await recordF6(app, valueWindow, 200, 2500, testInfo);
    expect(actions.map((a) => a.type)).toEqual(['key', 'type']);
    const ctx = actions[0].context_id;
    expect(Number.isInteger(ctx)).toBe(true);
    expectKey(actions[0], { key: 'F6', code: 'F6', context: ctx });
    expectType(actions[1], 'set by the window', ctx);
    expectLintClean(file);
  });
});

test.describe('past the second', () => {
  test.use({ valueWindowDelayMs: 1800 });
  test('a value the program sets 1800 ms after a key in its window is not written', async ({
    app,
    valueWindow,
  }, testInfo) => {
    const { file, actions } = await recordF6(app, valueWindow, 1800, 4000, testInfo);
    expect(actions.map((a) => a.type)).toEqual(['key']);
    expectKey(actions[0], { key: 'F6', code: 'F6', context: actions[0].context_id });
    expectLintClean(file);
  });
});
