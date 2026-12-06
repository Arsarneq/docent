/**
 * A key press that scrolls the page, and the end of that scroll.
 *
 * The browser animates a key's scroll, so its scroll events run on for a while
 * after the press. `pressAndAwaitScrollEnd` returns at the page's `scrollend`,
 * well inside the 300 ms a scroll takes to settle in the recorder
 * (SCROLL_DEBOUNCE in lib/capture-timing.js), so the scroll is still settling
 * when the next input comes. `lastScrollAt` reads the time of the page's last
 * scroll event, so a case can assert that its next input came while the scroll
 * was still settling.
 */

/**
 * Press `key` on the page and wait until the scroll it makes has ended.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} key
 * @param {{ timeout?: number }} [opts] — throws when no scroll ends within it
 */
export async function pressAndAwaitScrollEnd(page, key, { timeout = 5_000 } = {}) {
  await page.evaluate(() => {
    window.__docentTestScrollEnded = new Promise((resolve) =>
      document.addEventListener('scrollend', resolve, { once: true, capture: true }),
    );
    document.addEventListener(
      'scroll',
      () => {
        window.__docentTestLastScrollAt = Date.now();
      },
      { capture: true },
    );
  });
  await page.keyboard.press(key);
  const ended = await page.evaluate(
    (ms) =>
      Promise.race([
        window.__docentTestScrollEnded.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), ms)),
      ]),
    timeout,
  );
  if (!ended) throw new Error(`Timed out waiting for the scroll ${key} made to end`);
}

/**
 * The time of the page's last scroll event since `pressAndAwaitScrollEnd`.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<number>} Unix milliseconds
 */
export function lastScrollAt(page) {
  return page.evaluate(() => window.__docentTestLastScrollAt);
}
