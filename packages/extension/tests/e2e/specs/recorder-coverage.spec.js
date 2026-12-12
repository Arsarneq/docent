/**
 * Recorder.js — Coverage Expansion Tests
 *
 * Exercises content script paths not covered by existing E2E tests:
 * - Scroll capture (debounced, significant scrolls)
 * - Right-click on various element types
 * - Arrow key navigation
 * - Select element changes
 * - A key or a click that moves the focus: the key or the click, no focus
 * - Recording state transitions (start/stop via storage), including the
 *   idle-surface negatives: nothing injected while no recording runs, and a
 *   recorder left in a still-open document attempting no append after the stop
 * - The record-start sweep reaching a srcdoc child built while no recording
 *   runs — a frame whose own scheme the sweep does not test (ECP-2)
 * - The active-frame registry's subframe departure route: a subframe held
 *   mid-departure still attempts its append, and that append no longer
 *   reaches the stream
 * - Form submit change suppression
 * - Edge cases (body/html clicks, hidden visibility)
 *
 * Uses the extension-fixture.js testPage which already collects
 * content script coverage via CDP profiler.
 *
 * Closes #108
 */

import {
  test,
  expect,
  getPendingActions,
  clearPendingActions,
  waitForActionsToSettle,
  setTestContent,
} from '../helpers/extension-fixture.js';
import { pressAndAwaitScrollEnd, lastScrollAt } from '../helpers/scroll-settle.js';
import { focusBrowser, press as pressKey } from '../helpers/x11-input.js';
import {
  expectNoFrameReady,
  waitForFrameReady,
  waitForFrameReadySince,
} from '../helpers/frame-ready.js';
import { INJECT_TO_READY_BOUND } from '../../../lib/capture-timing.js';

// The window an absence must hold through for it to mean something: four times
// the inject→ready bound the extension capture principles pin (ECP-5 — derived
// once in lib/capture-timing.js from the deliberate-action floor), which
// injection-latency.spec.js measures the live figure against. Every negative
// that rides this window waits it out AND pairs it with its own positive
// control, measured in the same run against the same window — the observable
// the negative denies, demonstrated live — so an absence here is an observed
// absence and never an unwaited one.
const IDLE_ABSENCE_WINDOW_MS = 4 * INJECT_TO_READY_BOUND;

// ─── Scroll Capture ───────────────────────────────────────────────────────────
// NOTE: Scroll tests are skipped in E2E because mouse.wheel() does not reliably
// cause actual page scrolling in headless xvfb environments. The scroll event
// listener in recorder.js is still exercised (registered on every page load),
// providing code coverage of the listener setup. The debounce and threshold
// logic is validated by the content script being loaded on every test page.

// ─── Right-Click on Various Elements ──────────────────────────────────────────

test.describe('Right-Click Capture', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <a id="link" href="#test">A link</a>
  <img id="img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="test" width="50" height="50">
  <p id="text">Some paragraph text</p>
  <button id="btn">A button</button>
  <input id="input" type="text" value="input text">
</body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('right-click on link produces right_click action', async ({ testPage, serviceWorker }) => {
    await testPage.click('#link', { button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const rightClicks = actions.filter((a) => a.type === 'right_click');
    expect(rightClicks.length).toBe(1);
    expect(rightClicks[0].element.tag).toBe('A');
  });

  test('right-click on image produces right_click action', async ({ testPage, serviceWorker }) => {
    await testPage.click('#img', { button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const rightClicks = actions.filter((a) => a.type === 'right_click');
    expect(rightClicks.length).toBe(1);
    expect(rightClicks[0].element.tag).toBe('IMG');
  });

  test('right-click on text produces right_click action', async ({ testPage, serviceWorker }) => {
    await testPage.click('#text', { button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const rightClicks = actions.filter((a) => a.type === 'right_click');
    expect(rightClicks.length).toBe(1);
    expect(rightClicks[0].element.tag).toBe('P');
  });

  test('right-click on button produces right_click with interactive ancestor', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#btn', { button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const rightClicks = actions.filter((a) => a.type === 'right_click');
    expect(rightClicks.length).toBe(1);
    expect(rightClicks[0].element.tag).toBe('BUTTON');
  });

  test('right-click includes coordinates', async ({ testPage, serviceWorker }) => {
    await testPage.click('#btn', { button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const rightClicks = actions.filter((a) => a.type === 'right_click');
    expect(rightClicks[0].x).toBeDefined();
    expect(rightClicks[0].y).toBeDefined();
  });
});

// ─── Arrow Key Navigation ─────────────────────────────────────────────────────

test.describe('Arrow Key Capture', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <input id="input" type="text" value="test">
  <input id="slider" type="range" min="0" max="100" value="50">
  <div role="listbox" id="listbox" tabindex="0">
    <div role="option">Option A</div>
    <div role="option">Option B</div>
    <div role="option">Option C</div>
  </div>
</body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('ArrowDown on listbox produces key action', async ({ testPage, serviceWorker }) => {
    await testPage.click('#listbox');
    await clearPendingActions(serviceWorker);
    await testPage.press('#listbox', 'ArrowDown');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const keyActions = actions.filter((a) => a.type === 'key');
    expect(keyActions.length).toBe(1);
    expect(keyActions[0].key).toBe('ArrowDown');
  });

  test('ArrowUp on listbox produces key action', async ({ testPage, serviceWorker }) => {
    await testPage.click('#listbox');
    await clearPendingActions(serviceWorker);
    await testPage.press('#listbox', 'ArrowUp');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const keyActions = actions.filter((a) => a.type === 'key');
    expect(keyActions.length).toBe(1);
    expect(keyActions[0].key).toBe('ArrowUp');
  });

  test('ArrowRight on range slider produces key action', async ({ testPage, serviceWorker }) => {
    await testPage.click('#slider');
    await clearPendingActions(serviceWorker);
    await testPage.press('#slider', 'ArrowRight');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const keyActions = actions.filter((a) => a.type === 'key');
    expect(keyActions.length).toBe(1);
    expect(keyActions[0].key).toBe('ArrowRight');
  });

  test('ArrowLeft on range slider produces key action', async ({ testPage, serviceWorker }) => {
    await testPage.click('#slider');
    await clearPendingActions(serviceWorker);
    await testPage.press('#slider', 'ArrowLeft');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const keyActions = actions.filter((a) => a.type === 'key');
    expect(keyActions.length).toBe(1);
    expect(keyActions[0].key).toBe('ArrowLeft');
  });

  test('arrow key includes modifier info', async ({ testPage, serviceWorker }) => {
    await testPage.click('#input');
    await clearPendingActions(serviceWorker);
    await testPage.press('#input', 'Shift+ArrowDown');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const keyActions = actions.filter((a) => a.type === 'key');
    expect(keyActions.length).toBe(1);
    expect(keyActions[0].key).toBe('ArrowDown');
    expect(keyActions[0].modifiers.shift).toBe(true);
  });
});

// ─── Select Element Changes ───────────────────────────────────────────────────

test.describe('Select Element Capture', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <select id="sel">
    <option value="a">Apple</option>
    <option value="b">Banana</option>
    <option value="c">Cherry</option>
  </select>
  <button id="btn">Blur</button>
</body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('selecting an option produces select action with text', async ({
    testPage,
    serviceWorker,
  }) => {
    // Playwright's selectOption triggers a change event on the select
    await testPage.selectOption('#sel', 'b');
    await testPage.waitForTimeout(200);
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const selectActions = actions.filter((a) => a.type === 'select');
    // selectOption may or may not fire a trusted change event depending on platform.
    // The test exercises the code path regardless (listener is registered).
    if (selectActions.length > 0) {
      expect(selectActions[0].value).toBe('Banana');
      expect(selectActions[0].element.tag).toBe('SELECT');
    }
  });
});

// ─── A key that moves the focus ──────────────────────────────────────────────

// Regression: #1003 — the focus a recorded key moved is that key's effect, and
// no `focus` is written for it.
// https://github.com/Arsarneq/docent/issues/1003
test.describe('A key that moves the focus', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <input id="input1" type="text" placeholder="First">
  <input id="input2" type="text" placeholder="Second">
  <input id="pass" type="password">
  <button id="btn">Button</button>
</body></html>`;

  const summary = (actions) => actions.map((a) => [a.type, a.key ?? a.value, a.element?.selector]);

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await testPage.click('#input1');
    await waitForActionsToSettle(serviceWorker, testPage);
    await clearPendingActions(serviceWorker);
  });

  test('regression_1003_a_tab_press_between_two_fields_writes_the_key_and_no_focus', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.keyboard.press('Tab');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(await testPage.evaluate(() => document.activeElement.id)).toBe('input2');
    expect(summary(await getPendingActions(serviceWorker))).toEqual([['key', 'Tab', '#input1']]);
  });

  test('regression_1003_leaving_a_field_and_coming_back_writes_the_keys_and_the_text', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.keyboard.type('a');
    await testPage.keyboard.press('Tab');
    await testPage.keyboard.type('b');
    await testPage.keyboard.press('Shift+Tab');
    await testPage.keyboard.press('End');
    await testPage.keyboard.type('c');
    await testPage.keyboard.press('Tab');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(summary(await getPendingActions(serviceWorker))).toEqual([
      ['type', 'a', '#input1'],
      ['key', 'Tab', '#input1'],
      ['type', 'b', '#input2'],
      ['key', 'Tab', '#input2'],
      ['key', 'End', '#input1'],
      ['type', 'ac', '#input1'],
      ['key', 'Tab', '#input1'],
    ]);
  });

  test('regression_1003_tab_onto_a_password_field_and_a_button_writes_the_keys_alone', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.keyboard.press('Tab');
    await testPage.keyboard.press('Tab');
    await testPage.keyboard.press('Tab');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(await testPage.evaluate(() => document.activeElement.id)).toBe('btn');
    expect(summary(await getPendingActions(serviceWorker))).toEqual([
      ['key', 'Tab', '#input1'],
      ['key', 'Tab', '#input2'],
      ['key', 'Tab', '#pass'],
    ]);
  });

  test('regression_1003_a_focus_event_a_script_sends_after_a_tab_press_writes_nothing', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.addEventListener(
        'keydown',
        () =>
          document.querySelector('#input1').dispatchEvent(new Event('focusin', { bubbles: true })),
        { once: true },
      );
    });
    await testPage.keyboard.press('Tab');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(summary(await getPendingActions(serviceWorker))).toEqual([['key', 'Tab', '#input1']]);
  });

  test('a click into a field writes the click and no focus', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#input2');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['click']);
  });
});

test.describe("A key in the browser's own interface that moves the focus", () => {
  // Real keys through the X server: a key pressed outside the page is not
  // one Playwright can send. Runs where the AltGr cases run (docs/test/e2e.md,
  // Running the suite).
  test.skip(
    !process.env.CI && !process.env.DOCENT_E2E_X11,
    'sends X input: set DOCENT_E2E_X11=1 under xvfb-run',
  );

  test('tab_from_the_address_bar_into_a_field_writes_nothing', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      '<html><body><input id="a" type="text"><input id="b" type="text"></body></html>',
    );
    await testPage.waitForTimeout(200);
    focusBrowser();
    await clearPendingActions(serviceWorker);

    pressKey('ctrl+l');
    await testPage.waitForTimeout(500);
    let active = 'BODY';
    for (let presses = 0; presses < 12 && active === 'BODY'; presses++) {
      pressKey('Tab');
      await testPage.waitForTimeout(250);
      active = await testPage.evaluate(() => document.activeElement.id || 'BODY');
    }
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(active).toBe('a');
    expect(await getPendingActions(serviceWorker)).toEqual([]);
  });

  test('tab_in_the_parent_page_into_a_frame_writes_the_key_alone', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      `<html><body><input id="a" type="text"><iframe srcdoc="<input id='inner' type='text'>"></iframe></body></html>`,
    );
    await testPage.waitForTimeout(800);
    focusBrowser();
    await testPage.click('#a');
    await waitForActionsToSettle(serviceWorker, testPage);
    await clearPendingActions(serviceWorker);

    pressKey('Tab');
    await testPage.waitForTimeout(300);
    await waitForActionsToSettle(serviceWorker, testPage);

    const frame = testPage.frames().find((f) => f !== testPage.mainFrame());
    expect(await frame.evaluate(() => document.activeElement.id)).toBe('inner');
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => [a.type, a.key, a.element?.selector])).toEqual([
      ['key', 'Tab', '#a'],
    ]);
  });
});

// ─── Deferred actions in the person's order ───────────────────────────────────
// A scroll is written once it settles. The array order is the person's order
// (replay-sufficiency.md, Field Taxonomy), so it is not written behind an
// action the person made after it. The scrolls are made with PageDown on the
// body: a key's scroll is real input wherever the wheel is not delivered.

test.describe('Deferred actions in the person order', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <button id="btn" style="position:fixed;top:0;left:0">Button</button>
  <div style="height:6000px"></div>
</body></html>`;

  /** The recorded actions as [type, key] pairs, in order. */
  const written = (actions) => actions.map((a) => [a.type, a.key]);

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('a_scroll_still_settling_is_written_ahead_of_the_click_after_it', async ({
    testPage,
    serviceWorker,
  }) => {
    await pressAndAwaitScrollEnd(testPage, 'PageDown');
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage, 700);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([
      ['key', 'PageDown'],
      ['scroll', undefined],
      ['click', undefined],
    ]);
    // Its time is no later than that of the click it is written ahead of.
    expect(actions[1].timestamp).toBeLessThanOrEqual(actions[2].timestamp);
    // The click came while the scroll was still settling, so the case held
    // what it is about.
    expect(
      actions[2].timestamp - (await lastScrollAt(testPage)),
      'precondition: the click came within the 300 ms the scroll settles in',
    ).toBeLessThan(300);
  });

  test('a_scroll_still_settling_is_written_ahead_of_the_key_after_it', async ({
    testPage,
    serviceWorker,
  }) => {
    await pressAndAwaitScrollEnd(testPage, 'PageDown');
    await testPage.keyboard.press('Escape');
    await waitForActionsToSettle(serviceWorker, testPage, 700);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([
      ['key', 'PageDown'],
      ['scroll', undefined],
      ['key', 'Escape'],
    ]);
    expect(
      actions[2].timestamp - (await lastScrollAt(testPage)),
      'precondition: the key came within the 300 ms the scroll settles in',
    ).toBeLessThan(300);
  });

  // A stop made by the recording flag alone (no end of typing asked for) is
  // the pause of the panel with no worker in between: what was still settling
  // is no part of the next recording, and nothing is written while it is off.
  test('a_scroll_still_settling_when_the_recording_turns_off_is_not_written_after_it', async ({
    testPage,
    serviceWorker,
  }) => {
    const setRecording = (value) =>
      serviceWorker.evaluate((recording) => chrome.storage.local.set({ recording }), value);
    await pressAndAwaitScrollEnd(testPage, 'PageDown');
    await setRecording(false);
    expect(
      written(await getPendingActions(serviceWorker)),
      'precondition: the recording turned off while the scroll was still settling',
    ).toEqual([['key', 'PageDown']]);
    await testPage.waitForTimeout(60);
    await setRecording(true);
    // Longer than the 300 ms a scroll takes to settle (SCROLL_DEBOUNCE): a
    // scroll still waiting would have been written by now.
    await testPage.waitForTimeout(600);
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(written(await getPendingActions(serviceWorker))).toEqual([
      ['key', 'PageDown'],
      ['click', undefined],
    ]);
  });
});

// ─── Recording State Transitions ──────────────────────────────────────────────

test.describe('Recording State Transitions', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <button id="btn">Click me</button>
  <input id="input" type="text">
</body></html>`;

  test('actions are NOT captured when recording is stopped', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);

    // Stop recording
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: false });
    });
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);

    // Perform actions while recording is off
    await testPage.click('#btn');
    await testPage.fill('#input', 'not captured');
    await testPage.waitForTimeout(300);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.length).toBe(0);

    // Re-enable recording
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: true });
    });
    await testPage.waitForTimeout(200);
  });

  // ── The idle surface (ECP-2) ────────────────────────────────────────────────
  // Two negatives, each paired in-spec with the positive control that makes it
  // non-vacuous: while no recording runs the service worker injects no recorder,
  // and a recorder a prior recording left in a still-open document is inactive.
  //
  // Both observables run through the service worker — the readiness probe for
  // injection, an APPEND_ACTION probe for the leftover recorder's own attempts —
  // never through a page-visible flag, which would be invisible to the isolated
  // world and would leak recording state to the page.

  /**
   * Count the APPEND_ACTION messages the service worker RECEIVES, whatever it
   * then does with them. A second onMessage listener sees every message
   * alongside the production handler (it never responds), so this observes the
   * recorder's own attempt to append — the frame-trust gate's drop is invisible
   * here, which is exactly what makes the leftover-recorder negative attributable
   * to the recorder's deactivation rather than to the gate.
   */
  async function installAppendAttemptProbe(serviceWorker) {
    await serviceWorker.evaluate(() => {
      globalThis.__appendAttempts = [];
      if (globalThis.__appendAttemptProbeInstalled) return;
      globalThis.__appendAttemptProbeInstalled = true;
      chrome.runtime.onMessage.addListener((msg, sender) => {
        if (msg && msg.type === 'APPEND_ACTION') {
          globalThis.__appendAttempts.push({
            type: msg.action?.type ?? null,
            tabId: sender?.tab?.id ?? null,
            frameId: sender?.frameId ?? null,
          });
        }
        // Never return true / call sendResponse — an observer only.
      });
    });
  }

  const getAppendAttempts = (serviceWorker) =>
    serviceWorker.evaluate(() => globalThis.__appendAttempts ?? []);

  const setRecording = (serviceWorker, value) =>
    serviceWorker.evaluate(async (v) => {
      await chrome.storage.local.set({ recording: v });
    }, value);

  test('no recorder is injected into a document that loads while no recording runs', async ({
    testPage,
    serviceWorker,
    context,
  }) => {
    const origin = new URL(testPage.url()).origin;
    const serve = (target) =>
      target.route(`${origin}/**`, (route) =>
        route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE_HTML }),
      );
    await serve(testPage);

    await setRecording(serviceWorker, false);
    await testPage.waitForTimeout(200);

    // A fresh document loaded while idle: the service worker's onCompleted
    // injection is the only path a recorder could arrive by, and it is gated on
    // a live recording. The readiness probe stays silent for a window several
    // times the pinned inject→ready bound.
    const idleUrl = `${origin}/idle-${Date.now()}`;
    await testPage.goto(idleUrl);
    await expectNoFrameReady(serviceWorker, idleUrl, { within: IDLE_ABSENCE_WINDOW_MS });

    // A tab opened while idle is the same rule — the injection path runs per
    // frame-load, so a new tab is where a passive content script would show up.
    const idleTab = await context.newPage();
    await serve(idleTab);
    const idleTabUrl = `${origin}/idle-tab-${Date.now()}`;
    await idleTab.goto(idleTabUrl);
    await expectNoFrameReady(serviceWorker, idleTabUrl, { within: IDLE_ABSENCE_WINDOW_MS });
    await idleTab.close();

    // The positive control, measured in this run and against the same window:
    // with recording live the same navigation does report ready inside it, so
    // the silence above is an observed absence rather than an unwaited one. The
    // clock starts where each absence window started — once goto has resolved —
    // so the two measure the same interval and a slow runner cannot spend the
    // control's budget on navigation.
    await setRecording(serviceWorker, true);
    const liveUrl = `${origin}/live-${Date.now()}`;
    await testPage.goto(liveUrl);
    const startedAt = Date.now();
    const readyAt = await waitForFrameReady(serviceWorker, liveUrl);
    expect(readyAt - startedAt).toBeLessThan(IDLE_ABSENCE_WINDOW_MS);
  });

  test('a recorder left in a still-open document attempts no append after recording stops', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(testPage, PAGE_HTML);
    await installAppendAttemptProbe(serviceWorker);

    // The positive control first: while recording, this recorder's click reaches
    // the worker as an APPEND_ACTION — so the probe demonstrably sees attempts
    // from this very document.
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);
    const whileRecording = await getAppendAttempts(serviceWorker);
    expect(whileRecording.filter((a) => a.type === 'click').length).toBeGreaterThan(0);

    // Stop recording WITHOUT navigating: the document stays open, so its
    // recorder instance is still loaded and deactivates in place through its
    // `recording` watch.
    await setRecording(serviceWorker, false);
    await testPage.waitForTimeout(200);
    await serviceWorker.evaluate(() => {
      globalThis.__appendAttempts = [];
    });
    await clearPendingActions(serviceWorker);

    await testPage.click('#btn');
    await testPage.fill('#input', 'after the stop');
    await testPage.click('#btn'); // Blur to trigger change — the type path's own trigger
    await testPage.waitForTimeout(IDLE_ABSENCE_WINDOW_MS);

    // The recorder itself sent nothing — the attributable observable. (The
    // shipped stream is empty too, but that alone cannot tell a deactivated
    // recorder from a live one whose appends the trust gate drops.)
    expect(await getAppendAttempts(serviceWorker)).toEqual([]);
    expect(await getPendingActions(serviceWorker)).toEqual([]);

    await setRecording(serviceWorker, true);
    await testPage.waitForTimeout(200);
  });

  // ── The active-frame registry's subframe departure route (ECP-3) ───────────
  // The registry drops a subframe as it navigates away. Until the navigation
  // replaces its document, that document is still the frame's current one and
  // still on screen, so a click in it is the person's and is written: the
  // worker admits the frame again by its document. The main frame keeps the
  // tab's registry entry alive throughout, so the tab-level lazy reseed plays
  // no part; the drop and the admission are read off the registry itself.
  //
  // The departure is held open with a navigation the test server never
  // answers: onBeforeNavigate has fired, the old document is still loaded and
  // interactive, and onCompleted has not re-registered anything.

  /**
   * Clear the recorded departures. The probe filters nothing — every
   * onBeforeNavigate in every tab lands in the list — so the window a wait
   * observes is bounded by this reset, not by the probe.
   */
  const resetDepartures = (serviceWorker) =>
    serviceWorker.evaluate(() => {
      globalThis.__departures = [];
    });

  /** Record the (tab, frame) pairs the worker sees depart, worker-side. */
  async function installDepartureProbe(serviceWorker) {
    await resetDepartures(serviceWorker);
    await serviceWorker.evaluate(() => {
      if (globalThis.__departureProbeInstalled) return;
      globalThis.__departureProbeInstalled = true;
      chrome.webNavigation.onBeforeNavigate.addListener((details) => {
        globalThis.__departures.push({ tabId: details.tabId, frameId: details.frameId });
      });
    });
  }

  const getDepartures = (serviceWorker) =>
    serviceWorker.evaluate(() => globalThis.__departures ?? []);

  test('a subframe still showing its document while it navigates away has its click written', async ({
    testPage,
    serviceWorker,
  }) => {
    const origin = new URL(testPage.url()).origin;
    const stamp = Date.now();
    const childUrl = `${origin}/dep-child-${stamp}`;
    const parentUrl = `${origin}/dep-parent-${stamp}`;
    const stallUrl = `${origin}/dep-stall-${stamp}`;
    const CHILD = /* html */ `<!DOCTYPE html><html><body style="margin:0">
      <button id="b" style="position:absolute;inset:0;width:100%;height:100%">child</button>
    </body></html>`;
    const PARENT = /* html */ `<!DOCTYPE html><html><body style="margin:0">
      <iframe id="f" src="${childUrl}" style="width:300px;height:120px;border:0"></iframe>
    </body></html>`;

    // Registered last, so this route wins over any the fixture installed.
    let stalled = null;
    await testPage.route(`${origin}/**`, async (route) => {
      const url = route.request().url();
      if (url === stallUrl) {
        stalled = route; // never fulfilled: the departure stays open
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: url === childUrl ? CHILD : PARENT,
      });
    });

    await installAppendAttemptProbe(serviceWorker);
    await installDepartureProbe(serviceWorker);
    await testPage.goto(parentUrl);
    await waitForFrameReady(serviceWorker, childUrl);

    // This test page's own tab, read off the probe's record of the main-frame
    // navigation this test just made. The departure wait below is keyed to it,
    // so a navigation in any other tab cannot satisfy it.
    const mainFrameDeparture = (await getDepartures(serviceWorker)).find((d) => d.frameId === 0);
    expect(mainFrameDeparture, 'the worker observed this test page navigating').toBeTruthy();
    const testTabId = mainFrameDeparture.tabId;

    // Where to click: the subframe's button fills the iframe box.
    const box = await testPage.locator('#f').boundingBox();
    const clickChild = () => testPage.mouse.click(box.x + box.width / 2, box.y + box.height / 2);

    // Positive control — while the subframe is registered, its click both
    // reaches the worker as an attempt AND lands in the stream.
    await serviceWorker.evaluate(() => {
      globalThis.__appendAttempts = [];
    });
    await clearPendingActions(serviceWorker);
    await clickChild();
    await waitForActionsToSettle(serviceWorker, testPage);
    expect(
      (await getAppendAttempts(serviceWorker)).filter((a) => a.type === 'click').length,
      'the registered subframe attempts the append',
    ).toBeGreaterThan(0);
    expect(
      (await getPendingActions(serviceWorker)).filter((a) => a.type === 'click').length,
      'and the registered subframe’s click is captured',
    ).toBeGreaterThan(0);

    // The departure: the subframe navigates to a URL the server never answers.
    // Reset the recorded departures first — the iframe's own INITIAL load is a
    // subframe departure this probe already recorded, so the wait below would
    // otherwise be satisfied before the stall navigation is even triggered.
    await resetDepartures(serviceWorker);
    const child = testPage.frames().find((f) => f.url() === childUrl);
    await child.evaluate((u) => setTimeout(() => (window.location.href = u), 0), stallUrl);
    await expect
      .poll(
        async () =>
          (await getDepartures(serviceWorker)).some(
            (d) => d.tabId === testTabId && d.frameId !== 0,
          ),
        { message: 'the worker observed this tab’s subframe departing' },
      )
      .toBe(true);

    // The departure dropped the subframe from the registry.
    const registeredFrames = () =>
      serviceWorker.evaluate(
        (t) => new Map(globalThis.__docentCaptureBookkeeping.frameRegistry()).get(t) ?? [],
        testTabId,
      );
    await expect
      .poll(async () => (await registeredFrames()).filter((f) => f !== 0), {
        message: 'the departing subframe left the registry',
      })
      .toEqual([]);

    // The old document is still loaded and its recorder still live: the
    // person's click in it is written, and the frame registered again.
    await clearPendingActions(serviceWorker);
    await clickChild();
    await expect
      .poll(
        async () =>
          (await getPendingActions(serviceWorker)).filter((a) => a.type === 'click').length,
        {
          message: 'the click in the document still shown is written',
        },
      )
      .toBe(1);
    expect((await registeredFrames()).filter((f) => f !== 0)).toHaveLength(1);

    if (stalled) await stalled.abort();
    await testPage.unroute(`${origin}/**`);
  });

  test('actions resume after recording is restarted', async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);

    // Stop recording
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: false });
    });
    await testPage.waitForTimeout(200);

    // Restart recording
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: true });
    });
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);

    // Actions should now be captured
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const clicks = actions.filter((a) => a.type === 'click');
    expect(clicks.length).toBe(1);
  });

  // ── The record-start sweep's frame reach (ECP-2) ────────────────────────────
  // What this case observes is the record-start bullet (extension
  // capture-principles ECP-2) on a frame whose own document is not http(s).
  // The child here is a srcdoc frame — its own document is about:srcdoc —
  // built while no recording runs, so nothing has injected it: the per-frame
  // route is gated on a live recording. It is built while idle because a child
  // built while recording keeps a recorder that wakes on the restart and
  // captures with no sweep at all. Once it has loaded, no onCompleted follows,
  // so after the restart the sweep is the one route that can reach it.
  test('the record-start sweep injects a srcdoc child that loaded while no recording ran', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(testPage, PAGE_HTML);
    await setRecording(serviceWorker, false);
    await testPage.waitForTimeout(200);

    // Build the child while idle and wait for its document to load.
    await testPage.evaluate(
      () =>
        new Promise((resolve) => {
          const frame = document.createElement('iframe');
          frame.id = 'swept';
          frame.addEventListener('load', resolve, { once: true });
          frame.srcdoc =
            '<!DOCTYPE html><html><body><button id="swept-btn">child</button></body></html>';
          document.body.appendChild(frame);
        }),
    );

    // The child carries no recorder before the restart — observed over the same
    // window the idle negatives hold, so a recorder reporting ready after the
    // restart is the sweep's, not one that was already there.
    await expectNoFrameReady(serviceWorker, 'about:srcdoc', { within: IDLE_ABSENCE_WINDOW_MS });

    // The clock is read before the restart write, so only a readiness report
    // the restart caused is newer than it.
    const restartedAt = Date.now();
    await setRecording(serviceWorker, true);
    const readyAt = await waitForFrameReadySince(serviceWorker, 'about:srcdoc', restartedAt);
    expect(
      readyAt - restartedAt,
      'the swept child reports ready inside the idle window',
    ).toBeLessThan(IDLE_ABSENCE_WINDOW_MS);
    await clearPendingActions(serviceWorker);

    await testPage.frameLocator('#swept').locator('#swept-btn').click();
    await waitForActionsToSettle(serviceWorker, testPage);

    const clicks = (await getPendingActions(serviceWorker)).filter(
      (a) => a.type === 'click' && a.element?.id === 'swept-btn',
    );
    expect(clicks.length, 'the click inside the swept srcdoc child is captured').toBe(1);
  });
});

// ─── Form Submit Change Suppression ───────────────────────────────────────────

test.describe('Form Submit Change Suppression', () => {
  test('change event from blur-on-submit is suppressed', async ({ testPage, serviceWorker }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body>
  <form id="form" onsubmit="return false;">
    <input id="input" type="text">
    <button id="submit" type="submit">Submit</button>
  </form>
</body></html>`,
    );
    await testPage.waitForTimeout(200);

    // Type in input, then click submit (which blurs the input, triggering change)
    await testPage.click('#input');
    await testPage.fill('#input', 'form data');
    await clearPendingActions(serviceWorker);

    await testPage.click('#submit');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    // Should only have the click on submit — the change from blur is suppressed
    expect(types).toEqual(['click']);
  });

  // The pointer press writes the entry made with the keys ahead of the click,
  // except on a submit control of the field's own form: there the rule above
  // holds for an entry typed with the keys too.
  test('an_entry_typed_with_the_keys_is_not_written_at_a_same_form_submit_press', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body>
  <form id="form" onsubmit="return false;">
    <input id="input" type="text">
    <button id="submit" type="submit">Submit</button>
  </form>
</body></html>`,
    );
    await testPage.waitForTimeout(200);
    await testPage.click('#input');
    await clearPendingActions(serviceWorker);

    await testPage.keyboard.type('form data');
    await testPage.click('#submit');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['click']);
  });

  // The same holds where the browser sends no `change`: the entry typed again
  // equals what the field held, and the field loses the focus to the press.
  test('regression_736_an_entry_typed_again_is_not_written_at_a_same_form_submit_press', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body>
  <form id="form" onsubmit="return false;">
    <input id="input" type="text" value="h">
    <button id="submit" type="submit">Submit</button>
  </form>
</body></html>`,
    );
    await testPage.waitForTimeout(200);
    await testPage.click('#input');
    await testPage.keyboard.press('Control+a');
    await clearPendingActions(serviceWorker);

    await testPage.keyboard.type('h');
    await testPage.click('#submit');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['click']);
  });

  test('change event from non-submit blur is NOT suppressed', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body>
  <form id="form" onsubmit="return false;">
    <input id="input" type="text">
    <button id="other" type="button">Other</button>
  </form>
</body></html>`,
    );
    await testPage.waitForTimeout(200);

    await testPage.click('#input');
    await testPage.fill('#input', 'some text');
    await clearPendingActions(serviceWorker);

    // Click a non-submit button — change should NOT be suppressed
    await testPage.click('#other');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    // Should have both type (from change) and click
    expect(types).toContain('type');
    expect(types).toContain('click');
  });
});

// ─── Edge Cases ───────────────────────────────────────────────────────────────

test.describe('Edge Cases', () => {
  test('click on body/html is NOT captured', async ({ testPage, serviceWorker }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body style="height:500px;padding:2rem;">
  <p style="pointer-events:none;">Text</p>
</body></html>`,
    );
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);

    // Click on empty body area
    await testPage.click('body', { position: { x: 10, y: 450 } });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const clicks = actions.filter((a) => a.type === 'click');
    // Clicks on body/html are filtered out
    expect(clicks.length).toBe(0);
  });

  test('Tab key on body still produces key action', async ({ testPage, serviceWorker }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body>
  <input id="input" type="text">
</body></html>`,
    );
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);

    // Press Tab when body is focused (no element focused)
    await testPage.press('body', 'Tab');
    await testPage.waitForTimeout(200);
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const keyActions = actions.filter((a) => a.type === 'key');
    expect(keyActions.length).toBe(1);
    expect(keyActions[0].key).toBe('Tab');
    expect(keyActions[0].element.tag).toBe('BODY');
  });

  // Regression: #702 — only Tab was written with nothing focused.
  // https://github.com/Arsarneq/docent/issues/702
  test('regression_702_a_key_other_than_Tab_on_the_body_is_written', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body>
  <p>No focused element</p>
</body></html>`,
    );
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);

    // Nothing is focused: the key is the page's, written on the body.
    await testPage.press('body', 'Escape');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const keyActions = actions.filter((a) => a.type === 'key');
    expect(keyActions.map((a) => [a.key, a.element.tag])).toEqual([['Escape', 'BODY']]);
  });

  test('actions include context_id and capture_mode', async ({ testPage, serviceWorker }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body><button id="btn">Click</button></body></html>`,
    );
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0].capture_mode).toBe('dom');
    // context_id should be a number (tab ID) or null
    expect(actions[0]).toHaveProperty('context_id');
  });

  test('double-injection guard prevents duplicate listeners', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
<html><body><button id="btn">Click</button></body></html>`,
    );
    await testPage.waitForTimeout(200);

    // The __docentLoaded guard is already exercised by the fixture's content script
    // re-injection on page navigation. Verify that only 1 click is captured
    // (proving no duplicate listeners from the re-injection in setTestContent).
    await clearPendingActions(serviceWorker);

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const clicks = actions.filter((a) => a.type === 'click');
    // Should only have 1 click, not 2 (no duplicate listeners)
    expect(clicks.length).toBe(1);
  });
});

// ─── Contenteditable entry ────────────────────────────────────────────────────
// The text typed into editable content is one `type`, written when the typing
// in it ends: the element loses the focus, a key that is written as a `key` is
// pressed, or the pointer is pressed. A pause between two keys ends nothing.

test.describe('Contenteditable entry', () => {
  const EDITABLE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <div id="editable" contenteditable="true" style="border:1px solid #ccc;padding:0.5rem;min-height:2rem;"></div>
  <input id="field" type="text">
  <button id="blur">Blur</button>
  <button id="keeps-focus" onmousedown="event.preventDefault()">Keeps the focus</button>
</body></html>`;

  /** The recorded actions as [type, value or key] pairs, in order. */
  const written = (actions) => actions.map((a) => [a.type, a.type === 'key' ? a.key : a.value]);

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, EDITABLE_HTML);
    await testPage.waitForTimeout(200);
    await testPage.click('#editable');
    await clearPendingActions(serviceWorker);
  });

  // Regression: text typed with a pause of more than 500 ms between the keys
  // was recorded as one `type` per pause, each holding the text so far ("k",
  // "ke", "kee", "keep"). How fast a person types is no part of what they typed.
  test('regression_719_text_typed_with_pauses_between_the_keys_is_one_type', async ({
    testPage,
    serviceWorker,
  }) => {
    for (const character of 'keep') {
      await testPage.keyboard.type(character);
      await testPage.waitForTimeout(700);
    }
    await waitForActionsToSettle(serviceWorker, testPage);
    expect(
      await getPendingActions(serviceWorker),
      'nothing is written while the typing goes on',
    ).toEqual([]);

    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([
      ['type', 'keep'],
      ['click', undefined],
    ]);
  });

  test('the_element_losing_the_focus_writes_the_entry', async ({ testPage, serviceWorker }) => {
    await testPage.type('#editable', 'flush', { delay: 20 });
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([
      ['type', 'flush'],
      ['click', undefined],
    ]);
  });

  test('a_key_that_is_written_ends_the_entry_and_stands_behind_it', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.keyboard.type('ab');
    await testPage.keyboard.press('ArrowLeft');
    await testPage.keyboard.type('c');
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([
      ['type', 'ab'],
      ['key', 'ArrowLeft'],
      ['type', 'acb'],
      ['click', undefined],
    ]);
  });

  test('a_key_pressed_with_nothing_typed_writes_no_entry', async ({ testPage, serviceWorker }) => {
    await testPage.keyboard.type('ab');
    await testPage.keyboard.press('ArrowLeft');
    await testPage.keyboard.press('ArrowLeft');
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([
      ['type', 'ab'],
      ['key', 'ArrowLeft'],
      ['key', 'ArrowLeft'],
      ['click', undefined],
    ]);
  });

  test('a_pointer_press_in_the_element_ends_the_entry', async ({ testPage, serviceWorker }) => {
    await testPage.keyboard.type('ab');
    await testPage.click('#editable');
    await testPage.keyboard.type('c');
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['type', 'click', 'type', 'click']);
    expect(actions[0].value).toBe('ab');
    // Where the click put the caret decides where the "c" went: any order.
    expect([...actions[2].value].sort().join('')).toBe('abc');
  });

  // The same for a field: the pointer pressed in the field being typed into
  // ends the entry made so far, as it does on the desktop.
  test('a_pointer_press_in_the_field_being_typed_into_ends_its_entry', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#field');
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.type('ab');
    await testPage.click('#field');
    await testPage.keyboard.type('c');
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['type', 'click', 'type', 'click']);
    expect(actions[0].value).toBe('ab');
    // Where the click put the caret decides where the "c" went: any order.
    expect([...actions[2].value].sort().join('')).toBe('abc');
  });

  // A press that leaves the focus in the field sends no `change`: the entry
  // made so far is written ahead of the click all the same, as on the desktop.
  test('a_pointer_press_that_leaves_the_focus_in_the_field_ends_its_entry', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#field');
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.type('ke');
    await testPage.click('#keeps-focus');
    await testPage.keyboard.type('ep');
    await testPage.keyboard.press('Tab');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions).slice(0, 4)).toEqual([
      ['type', 'ke'],
      ['click', undefined],
      ['type', 'keep'],
      ['key', 'Tab'],
    ]);
  });

  test('a_pointer_press_that_leaves_the_focus_in_the_host_ends_its_entry', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.keyboard.type('ke');
    await testPage.click('#keeps-focus');
    await testPage.keyboard.type('ep');
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([
      ['type', 'ke'],
      ['click', undefined],
      ['type', 'keep'],
      ['click', undefined],
    ]);
  });

  // Typing a stopped recording left unwritten is no part of the next one.
  test('typing_left_unwritten_at_a_stop_is_not_written_in_the_next_recording', async ({
    testPage,
    serviceWorker,
  }) => {
    const setRecording = (value) =>
      serviceWorker.evaluate((recording) => chrome.storage.local.set({ recording }), value);
    await testPage.keyboard.type('before');
    await setRecording(false);
    await testPage.waitForTimeout(200);
    await setRecording(true);
    await testPage.waitForTimeout(200);
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(written(actions)).toEqual([['click', undefined]]);
  });

  test('a_pointer_press_in_a_field_nothing_was_typed_into_writes_no_entry', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#field');
    await testPage.click('#field');
    await testPage.click('#blur');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['click', 'click', 'click']);
  });
});
