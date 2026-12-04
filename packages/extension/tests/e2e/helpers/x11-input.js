/**
 * Real keyboard and mouse input through the X server the suite runs under
 * (Xvfb), for what Playwright cannot send: Playwright's key events go to the
 * page through the browser's debugging protocol, which carries no AltGr state,
 * so a page never sees `getModifierState('AltGraph')` true from them. Input
 * sent with xdotool goes through the X server and its keyboard layout, as a
 * person's does.
 *
 * Needs `xdotool` and `setxkbmap` on the machine (the CI job installs them).
 * A missing tool throws: no test is skipped for it.
 */

import { execFileSync } from 'node:child_process';

function xdotool(...args) {
  return execFileSync('xdotool', args, { encoding: 'utf8' });
}

/** Set the X server's keyboard layout, e.g. `dk` or `us`. */
export function setLayout(layout) {
  execFileSync('setxkbmap', [layout]);
}

/**
 * Give the browser window the X input focus, so the keys sent next reach it.
 * The suite's Xvfb has no window manager, so nothing else moves the focus.
 */
export function focusBrowser() {
  const windows = xdotool('search', '--onlyvisible', '--class', 'chromium|chrome')
    .trim()
    .split('\n')
    .filter(Boolean);
  if (windows.length !== 1) {
    throw new Error(`expected one visible browser window, found ${windows.length}`);
  }
  xdotool('windowfocus', '--sync', windows[0]);
}

/** Press and hold a key by its X keysym name, e.g. `ISO_Level3_Shift`. */
export function keyDown(keysym) {
  xdotool('keydown', keysym);
}

/** Release a key held with keyDown. */
export function keyUp(keysym) {
  xdotool('keyup', keysym);
}

/**
 * Let go of the modifier keys these specs hold, whatever a failed test left
 * down: a key up for a key that is not down changes nothing.
 */
export function releaseModifiers() {
  xdotool('keyup', 'ISO_Level3_Shift', 'Control_L', 'Alt_L', 'Alt_R');
}

/** Press and release a key by its X keysym name. */
export function press(keysym) {
  xdotool('key', keysym);
}

/**
 * Click the middle of an element with the X pointer. Where the page sits on
 * the screen is measured, not computed from the window's size: Playwright
 * gives the page a viewport of its own inside a larger window. The pointer is
 * moved once onto the page, and the page's own mousemove tells the offset
 * between screen and page.
 */
export async function click(page, selector) {
  const seen = page.evaluate(
    () =>
      new Promise((resolve) => {
        document.addEventListener(
          'mousemove',
          (e) => resolve({ dx: e.screenX - e.clientX, dy: e.screenY - e.clientY }),
          { once: true, capture: true },
        );
        // A point that lands on the browser's own bars sends the page no
        // mousemove: fail with that, not with the test's timeout.
        setTimeout(() => resolve(null), 5000);
      }),
  );
  const win = await page.evaluate(() => ({ x: window.screenX, y: window.screenY }));
  xdotool('mousemove', '--sync', String(win.x + 200), String(win.y + 200));
  xdotool('mousemove', '--sync', String(win.x + 201), String(win.y + 201));
  const offset = await seen;
  if (!offset) throw new Error('the X pointer moved onto the page sent it no mousemove within 5 s');
  const { dx, dy } = offset;
  const box = await page.locator(selector).boundingBox();
  xdotool(
    'mousemove',
    '--sync',
    String(Math.round(dx + box.x + box.width / 2)),
    String(Math.round(dy + box.y + box.height / 2)),
  );
  xdotool('click', '1');
}
