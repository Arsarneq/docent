/**
 * real-side-panel.js: the extension's side panel opened the way Chrome opens
 * it for a person: a SIDE_PANEL document in the window, not the panel's page
 * in a tab, which is what every other spec drives.
 *
 * Chrome opens a side panel only on a user gesture, so the helper opens
 * another page of the extension in a tab (`shared/views/views.html`, which no
 * code counts as a panel), puts a button on it whose click handler calls
 * `chrome.sidePanel.open` for that window, and clicks it with real Playwright
 * input. Playwright does not expose the side panel as a `Page`, so a spec
 * cannot click inside it: it talks to the service worker from the opener tab
 * (`send`), the way the panel does, and reads which panel documents Chrome
 * lists (`panelDocuments`). `{ newWindow: true }` opens the opener, and so
 * the side panel, in a window of its own.
 */

import { waitForState } from './deadline-poll.js';

const OPENER_PATH = 'shared/views/views.html';
const BUTTON_ID = 'e2e-open-side-panel';

/**
 * The panel documents Chrome lists for the extension, by kind.
 *
 * @param {import('@playwright/test').Page} page - Any page of the extension
 * @returns {Promise<{ sidePanel: number, tab: number }>}
 */
export function panelDocuments(page) {
  return page.evaluate(async () => {
    const url = chrome.runtime.getURL('sidepanel/index.html');
    const open = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL', 'TAB'] });
    const panels = open.filter((c) => c.documentUrl?.startsWith(url));
    return {
      sidePanel: panels.filter((c) => c.contextType === 'SIDE_PANEL').length,
      tab: panels.filter((c) => c.contextType === 'TAB').length,
    };
  });
}

/**
 * Open the real side panel in the window of a new opener tab (or of a new
 * window), and wait until Chrome lists one more side panel document.
 *
 * @param {import('@playwright/test').BrowserContext} context
 * @param {string} extensionId
 * @param {{ newWindow?: boolean }} [options]
 * @returns {Promise<{
 *   opener: import('@playwright/test').Page,
 *   send: (message: object) => Promise<unknown>,
 *   panelDocuments: () => Promise<{ sidePanel: number, tab: number }>,
 * }>}
 */
export async function openRealSidePanel(context, extensionId, { newWindow = false } = {}) {
  const url = `chrome-extension://${extensionId}/${OPENER_PATH}`;
  let opener;
  if (newWindow) {
    const helper = await context.newPage();
    await helper.goto(url);
    [opener] = await Promise.all([
      context.waitForEvent('page', (p) => p.url() === url),
      helper.evaluate((u) => chrome.windows.create({ url: u }), url),
    ]);
    await opener.waitForLoadState();
    await helper.close();
  } else {
    opener = await context.newPage();
    await opener.goto(url);
  }
  const before = (await panelDocuments(opener)).sidePanel;
  await opener.evaluate(async (id) => {
    const { id: windowId } = await chrome.windows.getCurrent();
    const button = document.createElement('button');
    button.id = id;
    button.textContent = 'Open the side panel';
    button.style.cssText = 'position:fixed;top:0;left:0;width:240px;height:60px;z-index:2147483647';
    // No await before open: the gesture must still be current when it runs.
    button.onclick = () => {
      chrome.sidePanel.open({ windowId }).then(
        () => (button.dataset.opened = 'yes'),
        (err) => (button.dataset.opened = String(err?.message ?? err)),
      );
    };
    document.body.appendChild(button);
  }, BUTTON_ID);
  await opener.click(`#${BUTTON_ID}`);
  const answer = await waitForState(
    () => opener.evaluate((id) => document.getElementById(id).dataset.opened ?? null, BUTTON_ID),
    (v) => v !== null,
    'chrome.sidePanel.open to answer',
  );
  if (answer !== 'yes') throw new Error(`chrome.sidePanel.open refused: ${answer}`);
  await waitForState(
    () => panelDocuments(opener),
    (docs) => docs.sidePanel === before + 1,
    'Chrome to list one more side panel document',
  );
  return {
    opener,
    send: (message) => opener.evaluate((m) => chrome.runtime.sendMessage(m), message),
    panelDocuments: () => panelDocuments(opener),
  };
}
