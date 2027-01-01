/**
 * Temporary measurement for #1293, removed before any pull request: the Save
 * As click of notepad-basics, repeated, with what the app's log says of how
 * the click's names were settled. It asserts nothing about the name.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, sendInput } from '../helpers/desktop.js';
import { startRecording, commitAndExport } from '../helpers/recording.js';

const NOTEPAD = { window: { process: 'notepad.exe' } };
const SAVE_AS = { window: { process: 'notepad.exe', title: '^Save As$' }, within: 10_000 };

// How the input is given: as the suite's test gives it, with a pause before
// the click, and with the keys further apart. TMP_1293_ONLY names the one to
// run where the others are left out.
const variants = [
  { id: 'as-is', before: [], gapMs: 30 },
  { id: 'pause', before: [{ wait: 1500 }], gapMs: 30 },
  { id: 'slow', before: [], gapMs: 80 },
].filter((v) => !process.env.TMP_1293_ONLY || v.id === process.env.TMP_1293_ONLY);

for (const variant of variants) {
  test(`tmp_1293 ${variant.id}`, async ({ app, notepad, scratch }, testInfo) => {
    const { panel } = app;
    await startRecording(panel, notepad, 'Save As');

    const path = join(scratch, 'delete_me_1109.txt');
    sendInput(
      [
        NOTEPAD,
        { chars: 'saved', scan: true },
        { key: 'ctrl+s', scan: true },
        SAVE_AS,
        { chars: path, scan: true },
        ...variant.before,
        { click: { id: '1', control: 'Button' } },
      ],
      { gapMs: variant.gapMs },
    );
    await expect.poll(() => existsSync(path), { timeout: 10_000 }).toBe(true);

    const { actions } = await commitAndExport(app, 'Save the text as a file', testInfo);

    const inField = (a) => a.element?.id === '1001';
    const clicks = actions.filter((a) => a.type === 'click');
    const click = clicks[clicks.length - 1];
    console.log(
      `[tmp-1293] ${JSON.stringify({
        variant: variant.id,
        name: click?.element?.name ?? null,
        selector: click?.element?.selector ?? null,
        mode: click?.capture_mode ?? null,
        types: actions.filter((a) => a.type === 'type' && inField(a)).length,
        keys: actions.filter((a) => a.type === 'key' && inField(a)).length,
        dialogs: actions.filter((a) => a.type === 'file_dialog').length,
      })}`,
    );
    for (const line of readFileSync(app.logPath, 'utf8').split(/\r?\n/)) {
      if (line.startsWith('tmp-1293 ')) console.log(`[tmp-1293:app] ${variant.id} ${line}`);
    }
  });
}
