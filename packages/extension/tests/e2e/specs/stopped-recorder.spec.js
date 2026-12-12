/**
 * Recorder — while no recording runs
 *
 * A recorder left in a still-open document after a recording stops is inactive
 * (extension capture-principles ECP-2): it makes no attempt to append, so no
 * input of the person's reaches the stream. The inputs below are one real input
 * for each kind of input the recorder listens for, given with the recording
 * stopped: a click, a right-click, a key, typed text in a field and in a
 * contenteditable host, a scroll, a drag, a file chosen and a
 * paste key. The service worker counts the append messages it receives,
 * whatever it then does with them, so a recorder that tried and was refused
 * further on still fails here. A control per case turns the recording on and
 * gives the same input: the recorder writes the action the case is about, so a
 * pass is never a recorder that was not there or an input that did not happen.
 * Not given here: an option chosen (the browser's list gives no trusted change
 * on the runner, as recorder-coverage's select case notes) and composition,
 * which the keyboard spec holds. Both share the change and input listeners that
 * the typed-text cases hold.
 */

import {
  test,
  expect,
  getPendingActions,
  clearPendingActions,
  waitForActionsToSettle,
  setTestContent,
} from '../helpers/extension-fixture.js';
import { pressAndAwaitScrollEnd } from '../helpers/scroll-settle.js';

const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <button id="btn" style="padding:1rem">Button</button>
  <input id="field" type="text" aria-label="Field">
  <select id="sel" aria-label="Choice"><option>one</option><option>two</option></select>
  <div id="editor" contenteditable="true" style="height:40px;border:1px solid #888">start</div>
  <input id="file" type="file">
  <div id="source" draggable="true" style="width:100px;height:60px;background:#ccc">Drag</div>
  <div id="target" style="width:200px;height:60px;background:#ddd">Target</div>
  <div style="height:3000px">tall</div>
</body></html>`;

/** What the person gives, one input per listener that reads input. */
const INPUTS = {
  'a click': [
    'click',
    async (page) => {
      await page.click('#btn');
    },
  ],
  'a right-click': [
    'right_click',
    async (page) => {
      await page.click('#btn', { button: 'right' });
    },
  ],
  'a key that is not text': [
    'key',
    async (page) => {
      await page.focus('#btn');
      await page.keyboard.press('Escape');
    },
  ],
  'typed text that the focus then leaves': [
    'type',
    async (page) => {
      await page.click('#field');
      await page.keyboard.type('abc');
      await page.keyboard.press('Tab');
    },
  ],
  'typed text in a contenteditable host that the focus then leaves': [
    'type',
    async (page) => {
      await page.click('#editor');
      await page.keyboard.type('abc');
      await page.keyboard.press('Tab');
    },
  ],
  'a scroll': [
    'scroll',
    async (page) => {
      await pressAndAwaitScrollEnd(page, 'PageDown');
      await page.waitForTimeout(700);
    },
  ],
  'a paste key': [
    'key',
    async (page) => {
      await page.focus('#field');
      await page.keyboard.press('Control+V');
    },
  ],
  'a drag': [
    'drag_start',
    async (page) => {
      const source = await page.locator('#source').boundingBox();
      const target = await page.locator('#target').boundingBox();
      await page.mouse.move(source.x + 50, source.y + 30);
      await page.mouse.down();
      await page.mouse.move(source.x + 60, source.y + 40, { steps: 3 });
      await page.mouse.move(target.x + 50, target.y + 30, { steps: 5 });
      await page.mouse.up();
    },
  ],
  'a file chosen': [
    'file_upload',
    async (page) => {
      const chooser = page.waitForEvent('filechooser');
      await page.click('#file');
      await (
        await chooser
      ).setFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
    },
  ],
};

const setRecording = (serviceWorker, value) =>
  serviceWorker.evaluate(async (v) => {
    await chrome.storage.local.set({ recording: v });
  }, value);

/** Count the append messages the worker receives, beside its own handler. */
async function installAppendAttemptProbe(serviceWorker) {
  await serviceWorker.evaluate(() => {
    globalThis.__appendAttempts = [];
    if (globalThis.__appendAttemptProbeInstalled) return;
    globalThis.__appendAttemptProbeInstalled = true;
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'APPEND_ACTION') {
        globalThis.__appendAttempts.push(msg.action?.type ?? null);
      }
    });
  });
}

const appendAttempts = (serviceWorker) => serviceWorker.evaluate(() => globalThis.__appendAttempts);

test.describe('Recorder — while no recording runs', () => {
  for (const [name, [expected, give]] of Object.entries(INPUTS)) {
    test(`${name} makes no append attempt, and the same input is written while recording`, async ({
      testPage,
      serviceWorker,
    }) => {
      await setTestContent(testPage, PAGE_HTML);
      await testPage.waitForTimeout(200);
      await installAppendAttemptProbe(serviceWorker);

      await setRecording(serviceWorker, false);
      await testPage.waitForTimeout(300);
      await clearPendingActions(serviceWorker);
      await give(testPage);
      await testPage.waitForTimeout(500);
      expect(await appendAttempts(serviceWorker)).toEqual([]);
      expect(await getPendingActions(serviceWorker)).toEqual([]);

      // The control: the recorder is there, and writes the same input.
      await setRecording(serviceWorker, true);
      await testPage.waitForTimeout(300);
      await give(testPage);
      await waitForActionsToSettle(serviceWorker, testPage);
      expect((await getPendingActions(serviceWorker)).map((a) => a.type)).toContain(expected);
    });
  }
});
