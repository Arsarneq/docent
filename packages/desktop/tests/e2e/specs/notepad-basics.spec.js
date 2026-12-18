/**
 * Notepad basics: a person types in Notepad, clicks into it, uses its
 * Format menu and closes it without saving, presses Alt alone, types a
 * dead key and AltGr on the Danish layout, and saves a file from the Save As
 * dialog, and the built app's export says exactly that.
 *
 * The expected recording was written from the specs before the code was read
 * (capture-principles DCP-6, DCP-7, DCP-9, DCP-10, DCP-11, DCP-13, DCP-14,
 * DCP-17, DCP-20;
 * session-format, Modifiers among it;
 * sufficiency-lint SL-1). Where the specs fix a value the test asserts it;
 * where they bound it the test checks the bound; where they leave it to timing
 * or to Notepad (timestamps, element identity, whether a switch back comes
 * after the dialog closes) the test does not assert it. What such an action holds when it comes is asserted.
 *
 * Input is real: key presses with scan codes, Unicode injection for a `text`
 * step, and mouse clicks, all through the input driver. The panel is driven
 * over the DevTools protocol, so its clicks are not input and the foreground
 * stays on Notepad.
 */

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, bringToFront, sendInput } from '../helpers/desktop.js';
import {
  expectModifiers,
  expectKey,
  expectType,
  expectClick,
  startRecording,
  commitAndExport,
  expectLintClean,
} from '../helpers/recording.js';

const NOTEPAD = { window: { process: 'notepad.exe' } };

test('typing in Notepad and closing it unsaved exports exactly those actions', async ({
  app,
  notepad,
}, testInfo) => {
  const { panel } = app;
  await startRecording(panel, notepad, 'Smoke');

  sendInput([
    NOTEPAD,
    { chars: 'keep aa', scan: true },
    { key: 'backspace', scan: true },
    { chars: ' word', scan: true },
    { key: 'ctrl+a', scan: true },
    { key: 'alt+f4', scan: true },
  ]);
  // Notepad's save-changes dialog takes the foreground itself; this only waits
  // for it and sends no input, which the recording would hold.
  bringToFront('notepad', { dialog: true, noInput: true });
  sendInput([NOTEPAD, { key: 'alt+n', scan: true }]);
  await expect.poll(() => notepad.exitCode, { timeout: 10_000 }).not.toBeNull();

  const { doc, file, actions } = await commitAndExport(
    app,
    'Type a line and close Notepad without saving',
    testInfo,
  );
  expect(doc.project.name).toBe('Smoke');

  // A: Notepad's main window. The typing is one held value per run of typing
  // keys, ended by the key that is not one (DCP-9).
  const [a1, a2, a3, a4, a5] = actions;
  const ctxA = a1.context_id;
  // A key in a window is attributed to it (DCP-14): never null here.
  expect(Number.isInteger(ctxA)).toBe(true);
  expectType(a1, 'keep aa', ctxA);
  expectKey(a2, { key: 'Backspace', code: 'Backspace', context: ctxA });
  expectType(a3, 'keep a word', ctxA);
  expectKey(a4, { key: 'a', code: 'KeyA', on: ['ctrl'], context: ctxA });
  expectKey(a5, { key: 'F4', code: 'F4', on: ['alt'], context: ctxA });

  // B: the save-changes dialog, introduced by a switch (DCP-7, DCP-20, DCP-13),
  // then the answer. The focus the dialog gives its first control writes
  // nothing (DCP-13).
  const [a6] = actions.slice(5);
  expect(a6.type).toBe('context_switch');
  expect(a6.source).toBe('notepad.exe');
  const ctxB = a6.context_id;
  expect(ctxB).not.toBe(ctxA);
  const answer = 6;
  expectKey(actions[answer], { key: 'n', code: 'KeyN', on: ['alt'], context: ctxB });

  // After the dialog closes the specs allow a switch back, nothing else, and no close: Notepad was open before the recording (DCP-7, DCP-13).
  // A switch back is the activation the system gives Notepad's main window, a
  // context the recording introduced (DCP-7), and passed the target filter
  // (DCP-5): it names Notepad's process, by name or by its id
  // (session-format, context_switch), and carries the main window's title,
  // which Notepad never leaves empty.
  for (const a of actions.slice(answer + 1)) {
    expect(a.type, `after the answer: ${a.type}`).toBe('context_switch');
    expect(a.context_id, 'the switch back enters the main window').toBe(ctxA);
    expect(['notepad.exe', `pid:${notepad.pid}`], 'the switch back names Notepad').toContain(
      a.source,
    );
    expect(typeof a.title === 'string' && a.title.length > 0, `title ${a.title}`).toBe(true);
  }

  // The schema and the sufficiency lint (SL-1). The start point is a stated
  // gap for a recording that starts in a window already in front; a key that
  // closes its window may get the stand-in element (docent#713), so
  // element-locators may fail on Alt+F4 or Alt+N and nowhere else.
  expectLintClean(
    file,
    new Set([`rec[0].step[0].action[4]:key`, `rec[0].step[0].action[${answer}]:key`]),
  );
});

test('regression_759 an Alt pressed alone in Notepad is exported as the key Alt', async ({
  app,
  notepad,
}, testInfo) => {
  const { panel } = app;
  await startRecording(panel, notepad, 'Alt alone');

  // Alt pressed and released alone puts the keyboard on Notepad's menu bar;
  // Escape gives it back to the editor, where the next letter lands.
  sendInput([
    NOTEPAD,
    { chars: 'ab', scan: true },
    { key: 'alt', scan: true },
    { key: 'esc', scan: true },
    { chars: 'c', scan: true },
  ]);

  const { doc, file, actions } = await commitAndExport(
    app,
    'Type, press Alt alone, leave the menu bar and type on',
    testInfo,
  );
  expect(doc.project.name).toBe('Alt alone');

  // The Alt is a key the program acted on, so it is written, once, with the
  // modifiers before it (none) and after the typing it ended (session-format,
  // the `key` table's row for an Alt pressed alone; DCP-13, DCP-9).
  expect(actions.map((a) => a.type)).toEqual(['type', 'key', 'key', 'type']);
  const [a1, a2, a3, a4] = actions;
  const ctxA = a1.context_id;
  expect(Number.isInteger(ctxA)).toBe(true);
  expectType(a1, 'ab', ctxA);
  expectKey(a2, { key: 'Alt', code: 'AltLeft', context: ctxA });
  expectKey(a3, { key: 'Escape', code: 'Escape', context: ctxA });
  expectType(a4, 'abc', ctxA);

  // The schema and the sufficiency lint (SL-1). Escape is pressed while the
  // menu bar holds the keyboard, so what it is described on is Notepad's to
  // decide: an element-locators failure may come on it and nowhere else.
  expectLintClean(file, new Set([`rec[0].step[0].action[2]:key`]));
});

test('clicks, Unicode typing, a long repeat and the Format menu in Notepad export exactly those actions', async ({
  app,
  notepad,
}, testInfo) => {
  const { panel } = app;
  await startRecording(panel, notepad, 'Clicks');

  // The whole sequence in one driver call. The editor is found by its
  // control id, 15, and the menu items by their shown text: the driver may see
  // Notepad's classic controls only by Win32 (driver README, Limits). Each
  // click lands in the middle of its element. Word Wrap is a saved Notepad
  // setting, so it is turned on and back off. The pop-up menu's guard
  // follows the driver README, Limits.
  const EDITOR = { click: { id: '15', control: 'Edit' } };
  const FORMAT = { click: { name: 'Format', control: 'MenuItem' } };
  const WRAP = { click: { name: 'Word Wrap', control: 'MenuItem' } };
  const e10 = 'e'.repeat(10);
  sendInput([
    NOTEPAD,
    EDITOR,
    { text: 'hello docent' },
    { key: 'ctrl+a', scan: true },
    { chars: 'keep', scan: true },
    EDITOR,
    { key: 'ctrl+a', scan: true },
    { chars: `k${e10}p`, scan: true },
    FORMAT,
    WRAP,
    FORMAT,
    WRAP,
  ]);

  const { doc, file, actions } = await commitAndExport(
    app,
    'Click into Notepad, type, and turn Word Wrap on and off',
    testInfo,
  );
  expect(doc.project.name).toBe('Clicks');

  // A: Notepad's main window, the session's first context (DCP-20): the first
  // click is in the window in front, so no switch comes before it. A click
  // ends the typing before it (DCP-7); a Unicode
  // injected key is a typing key (DCP-9), so the text is one `type`; the text
  // typed over a selection is the field's whole value (session-format, type),
  // every repeated key kept.
  const [a1, a2, a3, a4, a5, a6, a7] = actions;
  const ctxA = a1.context_id;
  expect(Number.isInteger(ctxA)).toBe(true);
  expectClick(a1, { name: 'Text Editor', tag: 'Edit', context: ctxA });
  expectType(a2, 'hello docent', ctxA);
  expectKey(a3, { key: 'a', code: 'KeyA', on: ['ctrl'], context: ctxA });
  expectType(a4, 'keep', ctxA);
  expectClick(a5, { name: 'Text Editor', tag: 'Edit', context: ctxA });
  expectKey(a6, { key: 'a', code: 'KeyA', on: ['ctrl'], context: ctxA });
  expectType(a7, `k${e10}p`, ctxA);

  // B: the Format menu, twice. The click on Format is in the main window. The
  // menu is a window of Notepad's own, and the click on Word Wrap is a click
  // into a window other than the one in front, so a switch into the menu's
  // context is recorded beside it (DCP-6). Whether the menu's window also
  // gets a context_open depends on whether Windows shows it at creation
  // (DCP-7), which the specs leave to Windows; one that comes names Notepad.
  // After the menu closes, a switch back may come before the next click on
  // Format.
  //
  // A click on a menu item that changes no value writes no `type`, so
  // nothing repeats the editor's value after a Word Wrap click. Word Wrap
  // closes its menu, so a click on it described after it took effect (a
  // pre-capture past its budget, DCP-13) names whatever is then at the
  // point, or no element: only a click described at the input itself
  // (described_after_ms 0) must name the item.
  const rest = actions.slice(7);
  const clicks = rest.filter((a) => a.type === 'click');
  expect(clicks).toHaveLength(4);
  for (const a of rest) {
    expect(['click', 'context_open', 'context_switch'], `menu part: ${a.type}`).toContain(a.type);
    if (a.type === 'context_open' || a.type === 'context_switch') {
      expect(['notepad.exe', `pid:${notepad.pid}`], `${a.type} names Notepad`).toContain(a.source);
    }
  }
  const introduced = new Set([ctxA]);
  for (const a of rest) {
    if (a.type === 'context_open' || a.type === 'context_switch') introduced.add(a.context_id);
    // Every action is in a context the recording introduced (DCP-20).
    expect(introduced.has(a.context_id), `${a.type} in context ${a.context_id}`).toBe(true);
  }
  const late = new Set();
  for (const [n, a] of clicks.entries()) {
    const at = rest.indexOf(a);
    if (n % 2 === 0) {
      // Format, in the main window; it opens the menu and stays where it is.
      expectClick(a, { name: 'Format', tag: 'MenuItem', context: ctxA });
    } else {
      // Word Wrap, in the menu's own context, with the switch beside it.
      expect(a.context_id, 'Word Wrap is in the menu, not the main window').not.toBe(ctxA);
      expect(rest[at - 1].type, 'a switch beside the click into the menu').toBe('context_switch');
      expect(rest[at - 1].context_id).toBe(a.context_id);
      if (a.element?.described_after_ms === 0) {
        expectClick(a, { name: 'Word Wrap', tag: 'MenuItem' });
      } else {
        expectModifiers(a);
        late.add(actions.indexOf(a));
      }
    }
  }

  // The schema and the sufficiency lint (SL-1). The start point is a stated
  // gap for a recording that starts in a window already in front. A Word Wrap
  // click described after its menu closed may carry an element with no
  // locators, so element-locators may fail there and nowhere else.
  expectLintClean(file, new Set([...late].map((k) => `rec[0].step[0].action[${k}]:click`)));
});

test('a dead key and AltGr on the Danish layout in Notepad export exactly those actions', async ({
  app,
  notepad,
}, testInfo) => {
  const { panel } = app;
  await startRecording(panel, notepad, 'Layout');

  // The runner's own layout is US. The driver's layout step gives Notepad's
  // window the Danish layout for this one call and puts it back after it
  // (driver README, Steps file). On it `oem_4` is the dead acute, AltGr with
  // E gives the euro sign, and AltGr is the right Alt key, for which Windows
  // also holds a left Ctrl.
  const EDITOR = { click: { id: '15', control: 'Edit' } };
  sendInput([
    NOTEPAD,
    { layout: '00000406' },
    EDITOR,
    { key: 'oem_4', scan: true },
    { chars: 'e', scan: true },
    { down: 'altgr', scan: true },
    { key: 'e', scan: true },
    { key: 'home', scan: true },
    EDITOR,
    { up: 'altgr', scan: true },
    { down: 'ctrl', scan: true },
    { down: 'altgr', scan: true },
    { key: 'end', scan: true },
    { up: 'altgr', scan: true },
    { up: 'ctrl', scan: true },
  ]);

  const { doc, file, actions } = await commitAndExport(
    app,
    'Type an accented letter and the euro sign, and press keys and click with AltGr held',
    testInfo,
  );
  expect(doc.project.name).toBe('Layout');

  // The dead key and the letter after it enter one character, and AltGr with
  // E another: both are text, one `type` of the field's value (DCP-9). A key
  // or a click with AltGr held states `alt_graph`, and not the Ctrl and the
  // Alt Windows holds for AltGr itself; a Ctrl of the person's own held with
  // it is `ctrl` (session-format, Modifiers).
  expect(actions).toHaveLength(5);
  const [a1, a2, a3, a4, a5] = actions;
  const ctxA = a1.context_id;
  expect(Number.isInteger(ctxA)).toBe(true);
  expectClick(a1, { name: 'Text Editor', tag: 'Edit', context: ctxA });
  expectType(a2, 'é€', ctxA);
  expectKey(a3, { key: 'Home', code: 'Home', on: ['alt_graph'], context: ctxA });
  expectClick(a4, { name: 'Text Editor', on: ['alt_graph'], context: ctxA });
  expectKey(a5, { key: 'End', code: 'End', on: ['ctrl', 'alt_graph'], context: ctxA });

  // The schema and the sufficiency lint (SL-1): the start point is a stated
  // gap for a recording that starts in a window already in front.
  expectLintClean(file);
});

// Regression: #1109 — a left click on a file dialog's Save button wrote the
// click and no file_dialog: the release closes the dialog before the click's
// worker read it.
// https://github.com/Arsarneq/docent/issues/1109
test('regression_1109 a click on the Save As dialog Save button exports the file saved', async ({
  app,
  notepad,
  scratch,
}, testInfo) => {
  const { panel } = app;
  await startRecording(panel, notepad, 'Save As');

  // Ctrl+S on an untitled Notepad opens Save As with the File name box
  // focused; the full path typed there, by key presses, names the file. The Save button is the
  // dialog's IDOK child, found by its control id where the runner's UI
  // Automation client does not read classic controls (driver README, Limits).
  const path = join(scratch, 'delete_me_1109.txt');
  const SAVE_AS = { window: { process: 'notepad.exe', title: '^Save As$' }, within: 10_000 };
  sendInput([
    NOTEPAD,
    { chars: 'saved', scan: true },
    { key: 'ctrl+s', scan: true },
    SAVE_AS,
    { chars: path, scan: true },
    { click: { id: '1', control: 'Button' } },
  ]);
  await expect.poll(() => existsSync(path), { timeout: 10_000 }).toBe(true);

  const { file, actions } = await commitAndExport(app, 'Save the text as a file', testInfo);

  // The click on Save and, beside it, the file it saved, as the dialog's
  // File name text showed it (DCP-6; DCP-13, the text as shown for a Save
  // As), in the dialog's context and naming Notepad (session-format,
  // file_dialog).
  const at = actions.findIndex((a) => a.type === 'click' && a.element?.name === 'Save');
  expect(at, `a click on Save among ${actions.map((a) => a.type)}`).toBeGreaterThan(-1);
  const click = actions[at];
  expectClick(click, { name: 'Save', tag: 'Button' });
  const dialogs = actions.filter((a) => a.type === 'file_dialog');
  expect(dialogs).toHaveLength(1);
  expect(actions[at + 1]).toBe(dialogs[0]);
  expect(dialogs[0].dialog_type).toBe('save_as');
  expect(dialogs[0].file_path.toLowerCase()).toBe(path.toLowerCase());
  expect(['notepad.exe', `pid:${notepad.pid}`]).toContain(dialogs[0].source);
  expect(dialogs[0].context_id).toBe(click.context_id);

  // The schema and the sufficiency lint (SL-1): the start point is a stated
  // gap for a recording that starts in a window already in front.
  expectLintClean(file);
});

// Regression: #1115 — a double-click on a file in a file dialog's item view
// wrote the two clicks and no file_dialog.
// https://github.com/Arsarneq/docent/issues/1115
test('regression_1115 a double-click on a file in the Open dialog exports the file opened', async ({
  app,
  notepad,
  scratch,
}, testInfo) => {
  const { panel } = app;
  const name = 'delete_me_1115.txt';
  const path = join(scratch, name);
  writeFileSync(path, 'opened');
  await startRecording(panel, notepad, 'Open');

  // Ctrl+O opens the Open dialog with the File name box focused; the scratch
  // folder's path and Enter open that folder in the dialog, and the double
  // click on the file's item opens it. The item is found by its name.
  const OPEN = { window: { process: 'notepad.exe', title: '^Open$' }, within: 10_000 };
  sendInput([
    NOTEPAD,
    { key: 'ctrl+o', scan: true },
    OPEN,
    { chars: scratch, scan: true },
    { key: 'enter', scan: true },
    { wait: 1000 },
    OPEN,
    { click: { name, control: 'ListItem' }, count: 2 },
    // Notepad shows the file it opened in its title; the key after the guard
    // only proves the guard was met.
    { window: { process: 'notepad.exe', title: '^delete_me_1115' }, within: 10_000 },
    { key: 'end', scan: true },
  ]);

  const { actions } = await commitAndExport(app, 'Open a file by a double-click', testInfo);

  // The file opened, beside the second click of the double-click, in the
  // dialog's context (DCP-6, DCP-10; session-format, file_dialog).
  const dialogs = actions.filter((a) => a.type === 'file_dialog');
  expect(dialogs, `actions: ${actions.map((a) => a.type)}`).toHaveLength(1);
  expect(dialogs[0].dialog_type).toBe('open');
  expect(dialogs[0].file_path.toLowerCase()).toBe(path.toLowerCase());
  expect(['notepad.exe', `pid:${notepad.pid}`]).toContain(dialogs[0].source);
  expect(actions[actions.indexOf(dialogs[0]) - 1].type).toBe('click');
});
