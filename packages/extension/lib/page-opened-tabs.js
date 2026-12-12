/**
 * The page-opened tab set (extension capture principles ECP-8): the tabs
 * created within the recent-action window after an in-page action, so that a
 * close of such a tab soon after an in-page action is taken for the page's
 * `window.close()`. It is held in a storage area, one key per tab, so that a
 * worker suspension keeps it (extension runtime ERT-1, the
 * `pageOpenedTab:<tab id>` row of ERT-3); a key per tab lets two tabs be added
 * or taken at once without one write replacing the other.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

const KEY_PREFIX = 'pageOpenedTab:';

const keyOf = (tabId) => `${KEY_PREFIX}${tabId}`;

/**
 * @param {{ get: Function, set: Function, remove: Function }} area — a
 *   `chrome.storage` area (the worker passes `chrome.storage.session`).
 */
export function createPageOpenedTabs(area) {
  return {
    /** Adds a tab to the set. */
    async add(tabId) {
      await area.set({ [keyOf(tabId)]: true });
    },
    /** Removes a tab from the set; answers whether the set held it. */
    async take(tabId) {
      const key = keyOf(tabId);
      const held = key in (await area.get(key));
      if (held) await area.remove(key);
      return held;
    },
    /** The tab ids the set holds. */
    async ids() {
      return Object.keys(await area.get(null))
        .filter((k) => k.startsWith(KEY_PREFIX))
        .map((k) => Number(k.slice(KEY_PREFIX.length)));
    },
  };
}
