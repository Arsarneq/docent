/**
 * Recorder — events a script sends
 *
 * The recorder writes what the person did, and the browser marks an event the
 * person caused as trusted (core CP-1; extension capture-principles ECP-8). A
 * script can send any event to any element, so each listener that reads input
 * either checks the mark or is meant to act on a script's event too. This spec
 * sends one event from the page's script to the listeners the other specs'
 * programmatic twins leave out, while the recorder holds the state the event
 * would act on, and asserts the recording is what the person's own input alone
 * gives. Every case but the two pinned ones ends with a real click on a control,
 * so a pass is never an idle recorder: the click is written, in its place among
 * the rest. Not pinned here: a script's keypress, window focus, pagehide and
 * dragend (the last has no trust check; a script's dragend ending a drag the
 * person started cannot be told from Playwright's own untrusted drop).
 *
 * What each case reads, and what the event would change if its listener took
 * it for the person's:
 *
 * - keyup, a window blur: a key the person holds stays held. A script's keyup
 *   for it, or a blur of the window, would end its time among the held keys,
 *   and the next action would not name it (`held_keys`).
 * - mousedown: a press ends the typing in the field the person is in, so the
 *   `type` is written at that press. A script's press would write it early,
 *   ahead of what the person does next.
 * - paste: a paste the person makes is written as `paste`. A script's would
 *   write one the person never made.
 * - input in a contenteditable host: the person's typing there is one `type`
 *   when it ends. A script's input event with a text the script set would
 *   write a `type` for text the person did not enter.
 *
 * Two entries stand as pinned known defects of docent#868: a drop a script
 * sends while a drag the person started is in flight, and a change a script
 * sends on a file input that took the person's click, are both written.
 */

import {
  test,
  expect,
  knownDefect,
  getPendingActions,
  clearPendingActions,
  waitForActionsToSettle,
  setTestContent,
} from '../helpers/extension-fixture.js';

const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <button id="ctl" style="padding:1rem">Control</button>
  <input id="field" type="text" aria-label="Field">
  <input id="readonly" readonly aria-label="Read-only">
  <div id="editor" contenteditable="true" style="height:40px;border:1px solid #888">start</div>
  <input id="file" type="file">
  <div id="source" draggable="true" style="width:100px;height:60px;background:#ccc">Drag</div>
  <div id="target" style="width:200px;height:60px;background:#ddd">Target</div>
</body></html>`;

/** The actions as [type, key or value, held_keys], the shape the cases compare. */
const shape = (actions) => actions.map((a) => [a.type, a.key ?? a.value, a.held_keys]);

/** Settle, then read what the recorder wrote. */
async function written(serviceWorker, page) {
  await waitForActionsToSettle(serviceWorker, page);
  return getPendingActions(serviceWorker);
}

test.describe('Recorder — events a script sends', () => {
  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  // The control for the two held-key cases: nothing sent, the key is named.
  test('a key held while the person clicks is named as held (control)', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.focus('#readonly');
    await testPage.keyboard.down('x');
    await testPage.click('#ctl');
    await testPage.keyboard.up('x');
    expect(shape(await written(serviceWorker, testPage))).toEqual([
      ['key', 'x', []],
      ['click', undefined, ['x']],
    ]);
  });

  test('a keyup a script sends for a key the person holds does not end its time held', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.focus('#readonly');
    await testPage.keyboard.down('x');
    await testPage.evaluate(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keyup', { code: 'KeyX', key: 'x', bubbles: true }),
      );
    });
    await testPage.click('#ctl');
    await testPage.keyboard.up('x');
    expect(shape(await written(serviceWorker, testPage))).toEqual([
      ['key', 'x', []],
      ['click', undefined, ['x']],
    ]);
  });

  test('a blur a script sends to the window does not end the time of a key the person holds', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.focus('#readonly');
    await testPage.keyboard.down('x');
    await testPage.evaluate(() => window.dispatchEvent(new Event('blur')));
    await testPage.click('#ctl');
    await testPage.keyboard.up('x');
    expect(shape(await written(serviceWorker, testPage))).toEqual([
      ['key', 'x', []],
      ['click', undefined, ['x']],
    ]);
  });

  test('a mousedown a script sends does not write the typing before the person ends it', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#field');
    await testPage.keyboard.type('abc');
    await testPage.evaluate(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    // Read before the person's own press: the text is still being typed.
    expect(shape(await written(serviceWorker, testPage))).toEqual([['click', undefined, []]]);
    await testPage.click('#ctl');
    expect(shape(await written(serviceWorker, testPage))).toEqual([
      ['click', undefined, []],
      ['type', 'abc', undefined],
      ['click', undefined, []],
    ]);
  });

  test('a paste a script sends writes no paste', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document
        .getElementById('field')
        .dispatchEvent(new window.ClipboardEvent('paste', { bubbles: true }));
    });
    await testPage.click('#ctl');
    expect(shape(await written(serviceWorker, testPage))).toEqual([['click', undefined, []]]);
  });

  test('an input event a script sends on a contenteditable host writes no type', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#editor');
    await testPage.evaluate(() => {
      const editor = document.getElementById('editor');
      editor.textContent = 'entered by a script';
      editor.dispatchEvent(
        new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'e' }),
      );
    });
    await testPage.click('#ctl');
    expect(shape(await written(serviceWorker, testPage))).toEqual([
      ['click', undefined, []],
      ['click', undefined, []],
    ]);
  });

  // docent#868: the drop listener acts on a script's drop while a drag the
  // person started is in flight (the allowance exists for Playwright's own
  // simulated drops). Pinned; the fix's PR makes this assertion plain.
  test('a drop a script sends while the person is dragging writes a drop (docent#868, pinned)', async ({
    testPage,
    serviceWorker,
  }) => {
    const source = await testPage.locator('#source').boundingBox();
    await testPage.mouse.move(source.x + 50, source.y + 30);
    await testPage.mouse.down();
    await testPage.mouse.move(source.x + 60, source.y + 40, { steps: 3 });
    await testPage.evaluate(() => {
      document
        .getElementById('target')
        .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true }));
    });
    await testPage.mouse.up();
    const types = (await written(serviceWorker, testPage)).map((a) => a.type);
    await knownDefect('docent#868', 'Received array:     ["drag_start", "drop"]', () =>
      expect(types).not.toContain('drop'),
    );
  });

  // docent#868: the change listener writes `file_upload` for a script's change
  // on a file input that took the person's click in the 10 s before and holds
  // a file (the allowance exists for the file chooser's own untrusted change).
  test('a change a script sends on a file input the person clicked writes a file_upload (docent#868, pinned)', async ({
    testPage,
    serviceWorker,
  }) => {
    const chooser = testPage.waitForEvent('filechooser');
    await testPage.click('#file');
    await chooser;
    await testPage.evaluate(() => {
      const input = document.getElementById('file');
      const dt = new DataTransfer();
      dt.items.add(new File(['scripted'], 'script.txt', { type: 'text/plain' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const types = (await written(serviceWorker, testPage)).map((a) => a.type);
    await knownDefect('docent#868', 'Received array:     ["click", "file_upload"]', () =>
      expect(types).not.toContain('file_upload'),
    );
  });
});
