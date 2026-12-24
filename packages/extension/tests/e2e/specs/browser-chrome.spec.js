/**
 * Browser Chrome Tests — tabs, windows and keys of the browser itself. A
 * number in a title is that of a step in tests/manual/browser-chrome.html.
 * What no test does is in docs/test/e2e.md, What no test does.
 *
 * Uses chrome.tabs/chrome.windows API via service worker evaluate
 * and Playwright keyboard shortcuts for browser chrome interactions.
 *
 * Covers issue #55.
 */

import {
  test,
  expect,
  setTestContent,
  getPendingActions,
  clearPendingActions,
  startRecordingFromAPage,
  waitForActionsToSettle,
} from '../helpers/extension-fixture.js';
import { RECORDING_PREDICATES } from '../../../../../scripts/sufficiency-lint.js';

test.describe('Manual Test 2 — Right-click link → Open in new tab', () => {
  test('right-click produces right_click action', async ({ testPage, serviceWorker }) => {
    await setTestContent(
      testPage,
      '<html><body><a id="link" href="http://example.com">Link</a></body></html>',
    );
    await clearPendingActions(serviceWorker);

    // Right-click the link
    await testPage.click('#link', { button: 'right' });
    await testPage.waitForTimeout(300);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toContain('right_click');
  });
});

test.describe('Manual Test 3 — Ctrl+L then Escape (the keys the page is sent)', () => {
  // Regression: #702 — a key pressed with nothing focused, and a shortcut the
  // page is sent, are key presses like any other and are written.
  // https://github.com/Arsarneq/docent/issues/702
  test('regression_702_the_keys_the_page_is_sent_are_written_on_the_body', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(testPage, '<html><body><p>Test</p></body></html>');
    await clearPendingActions(serviceWorker);

    // Driven here, both presses reach the page, with nothing focused. In a
    // browser a person drives, the address bar takes what follows Ctrl+L, and
    // the page is sent none of it.
    await testPage.keyboard.press('Control+l');
    await testPage.waitForTimeout(200);
    await testPage.keyboard.press('Escape');
    await testPage.waitForTimeout(500);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => [a.type, a.key, a.modifiers.ctrl, a.element.tag])).toEqual([
      ['key', 'l', true, 'BODY'],
      ['key', 'Escape', false, 'BODY'],
    ]);
  });
});

test.describe('Manual Test 4 — Select element via keyboard', () => {
  test('click select + arrow keys + Enter produces click + select', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      `<html><body>
        <select id="color">
          <option value="red">Red</option>
          <option value="green">Green</option>
          <option value="blue">Blue</option>
        </select>
      </body></html>`,
    );
    await clearPendingActions(serviceWorker);

    // Click the select to focus it
    await testPage.click('#color');
    await testPage.waitForTimeout(200);

    // Use keyboard to change selection
    await testPage.keyboard.press('ArrowDown');
    await testPage.keyboard.press('ArrowDown');
    await testPage.keyboard.press('Enter');
    await testPage.waitForTimeout(500);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toContain('click');
    expect(types).toContain('select');
  });
});

test.describe('Manual Test 5 — Ctrl+T (new tab)', () => {
  test('creating a new tab produces context_open', async ({ serviceWorker, testPage }) => {
    await clearPendingActions(serviceWorker);

    // Create a new tab via the extension API (simulates Ctrl+T)
    await serviceWorker.evaluate(async () => {
      await chrome.tabs.create({ url: 'about:blank' });
    });
    await testPage.waitForTimeout(500);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toContain('context_open');
  });
});

test.describe('Manual Test 6 — Ctrl+N (new window)', () => {
  test('creating a new window produces context_open', async ({ serviceWorker, testPage }) => {
    await clearPendingActions(serviceWorker);

    // Create a new window via the extension API (simulates Ctrl+N)
    const windowId = await serviceWorker.evaluate(async () => {
      const win = await chrome.windows.create({ url: 'about:blank' });
      return win.id;
    });
    await testPage.waitForTimeout(500);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toContain('context_open');

    // Clean up — close the window
    await serviceWorker.evaluate(async (id) => {
      await chrome.windows.remove(id);
    }, windowId);
  });
});

test.describe('Manual Test 7 — Ctrl+W (close tab)', () => {
  test('closing a tab produces context_close', async ({ serviceWorker, testPage }) => {
    // Create a tab to close
    const tabId = await serviceWorker.evaluate(async () => {
      const tab = await chrome.tabs.create({ url: 'about:blank' });
      return tab.id;
    });
    await testPage.waitForTimeout(300);
    await clearPendingActions(serviceWorker);

    // Close the tab (simulates Ctrl+W)
    await serviceWorker.evaluate(async (id) => {
      await chrome.tabs.remove(id);
    }, tabId);
    await testPage.waitForTimeout(500);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toContain('context_close');
  });
});

test.describe('Manual Test 9 — Click a tab (context_switch)', () => {
  test('switching tabs produces context_switch', async ({ serviceWorker, testPage }) => {
    // Create a second tab
    const tabId = await serviceWorker.evaluate(async () => {
      const tab = await chrome.tabs.create({ url: 'about:blank' });
      return tab.id;
    });
    await testPage.waitForTimeout(300);
    await clearPendingActions(serviceWorker);

    // Switch back to the original tab (simulates clicking a tab)
    const originalTabId = await serviceWorker.evaluate(async () => {
      const tabs = await chrome.tabs.query({ active: false });
      if (tabs.length > 0) {
        await chrome.tabs.update(tabs[0].id, { active: true });
        return tabs[0].id;
      }
      return null;
    });
    await testPage.waitForTimeout(500);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toContain('context_switch');
    // The switch names the tab the user activated.
    const contextSwitch = actions.find((a) => a.type === 'context_switch');
    expect(contextSwitch.context_id).toBe(originalTabId);

    // Clean up
    await serviceWorker.evaluate(async (id) => {
      await chrome.tabs.remove(id);
    }, tabId);
  });
});

test.describe('Manual Test 10 — Ctrl+X (cut)', () => {
  test('clearing input value produces click + type with empty value', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      '<html><body><input id="name" type="text" value="hello world" /><button id="other">Other</button></body></html>',
    );
    await clearPendingActions(serviceWorker);

    // Click the input to focus
    await testPage.click('#name');
    await testPage.waitForTimeout(200);

    // Select all and delete
    await testPage.keyboard.press('Home');
    await testPage.keyboard.press('Shift+End');
    await testPage.waitForTimeout(100);
    await testPage.keyboard.press('Delete');
    await testPage.waitForTimeout(200);

    // Click elsewhere to trigger the change event (blur fires change)
    await testPage.click('#other');
    await testPage.waitForTimeout(500);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toContain('click');
    expect(types).toContain('type');
    // The keys that selected and removed the text are written, in order, and
    // the emptied entry after the key that emptied it (#702).
    expect(actions.map((a) => [a.type, a.key ?? a.value])).toEqual([
      ['click', undefined],
      ['key', 'Home'],
      ['key', 'End'],
      ['key', 'Delete'],
      ['type', ''],
      ['click', undefined],
    ]);

    // The type action should have empty value (content was deleted)
    const typeAction = actions.find((a) => a.type === 'type');
    expect(typeAction.value).toBe('');
  });
});

// docent#1125: Clear discards the switch into a tab with the step's other
// pending actions; the next action in that tab has a switch written ahead of
// it (ECP-19), so the recording reads with every context introduced (SF-10).
test.describe('The switch ahead of a tab the recording has not introduced', () => {
  test('regression_1125_after_clear_the_next_action_in_a_tab_has_its_switch', async ({
    context,
    serviceWorker,
    testPage,
  }) => {
    await setTestContent(testPage, '<button id="a">A</button>');
    const other = await context.newPage();
    await other.goto(testPage.url());
    await setTestContent(other, '<button id="b">B</button>');
    await testPage.bringToFront();
    const send = await startRecordingFromAPage(context, serviceWorker, testPage);
    await testPage.waitForTimeout(300);

    await testPage.click('#a');
    await waitForActionsToSettle(serviceWorker, testPage);
    expect((await send({ type: 'STEP_COMMIT', narration: 'a' })).ok).toBe(true);

    await other.bringToFront();
    await other.click('#b');
    await waitForActionsToSettle(serviceWorker, other);
    expect((await send({ type: 'RECORDING_CLEAR' })).ok).toBe(true);

    await other.click('#b');
    await waitForActionsToSettle(serviceWorker, other);
    const pending = await getPendingActions(serviceWorker);
    expect(pending.map((a) => a.type)).toEqual(['context_switch', 'click']);
    const shown = await serviceWorker.evaluate(
      async (url) => (await chrome.tabs.query({ active: true, url })).map((t) => t.title),
      other.url(),
    );
    expect([pending[0].source, pending[0].title]).toEqual([other.url(), shown[0]]);
    expect((await send({ type: 'STEP_COMMIT', narration: 'b' })).ok).toBe(true);

    const recording = await serviceWorker.evaluate(async () => {
      const { projects, activeProjectId, activeRecordingId } = await chrome.storage.local.get([
        'projects',
        'activeProjectId',
        'activeRecordingId',
      ]);
      const project = projects.find((p) => p.project_id === activeProjectId);
      return project.recordings.find((r) => r.recording_id === activeRecordingId);
    });
    const introduced = RECORDING_PREDICATES.find((p) => p.id === 'context-introduced');
    expect(introduced.check(recording)).toEqual([]);
    await other.close();
  });
});
