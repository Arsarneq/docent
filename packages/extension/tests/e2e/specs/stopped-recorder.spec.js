/**
 * Recorder — while no recording runs
 *
 * A recorder left in a still-open document after a recording stops is inactive
 * (extension capture-principles ECP-2): it makes no attempt to append, so no
 * input of the person's reaches the stream. Each listener of the recorder that
 * reads input checks this, one by one, so each is held here by one real input
 * the person gives it with the recording stopped. The service worker counts the
 * append messages it receives, whatever it then does with them, so a recorder
 * that tried and was refused further on still fails here. A control per case
 * turns the recording on and gives the same input: the recorder writes it, so a
 * pass is never a recorder that was not there.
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
  'a click': async (page) => {
    await page.click('#btn');
  },
  'a right-click': async (page) => {
    await page.click('#btn', { button: 'right' });
  },
  'a key that is not text': async (page) => {
    await page.focus('#btn');
    await page.keyboard.press('Escape');
  },
  'typed text that the focus then leaves': async (page) => {
    await page.click('#field');
    await page.keyboard.type('abc');
    await page.keyboard.press('Tab');
  },
  'typed text in a contenteditable host that the focus then leaves': async (page) => {
    await page.click('#editor');
    await page.keyboard.type('abc');
    await page.keyboard.press('Tab');
  },
  'an option chosen with the keyboard': async (page) => {
    await page.focus('#sel');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Tab');
  },
  'a scroll': async (page) => {
    await pressAndAwaitScrollEnd(page, 'PageDown');
    await page.waitForTimeout(700);
  },
  'a drag': async (page) => {
    const source = await page.locator('#source').boundingBox();
    const target = await page.locator('#target').boundingBox();
    await page.mouse.move(source.x + 50, source.y + 30);
    await page.mouse.down();
    await page.mouse.move(source.x + 60, source.y + 40, { steps: 3 });
    await page.mouse.move(target.x + 50, target.y + 30, { steps: 5 });
    await page.mouse.up();
  },
  'a file chosen': async (page) => {
    const chooser = page.waitForEvent('filechooser');
    await page.click('#file');
    await (
      await chooser
    ).setFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
  },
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
  for (const [name, give] of Object.entries(INPUTS)) {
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
      expect((await getPendingActions(serviceWorker)).length).toBeGreaterThan(0);
    });
  }
});
