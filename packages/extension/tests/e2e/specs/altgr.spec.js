/**
 * AltGr Tests
 *
 * Verifies `modifiers.alt_graph` and the `ctrl` and `alt` beside it with real
 * key and pointer input through the X server, on a layout with AltGr (Danish)
 * and on one without (US). The table these follow is the session format's
 * §Modifiers.
 *
 * It runs only where CI or DOCENT_E2E_X11 is set (docs/test/e2e.md, Running
 * the suite): it moves the pointer and sets the keyboard layout of the
 * display it runs on. GitHub Actions sets CI, so in CI it never skips, and a
 * missing tool there fails it.
 */

import {
  test,
  expect,
  getPendingActions,
  clearPendingActions,
  waitForActionsToSettle,
  setTestContent,
} from '../helpers/extension-fixture.js';
import {
  setLayout,
  focusBrowser,
  keyDown,
  keyUp,
  press,
  click,
  releaseModifiers,
} from '../helpers/x11-input.js';

const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <input id="field" type="text">
  <button id="btn" style="width:200px;height:60px;">Button</button>
</body></html>`;

const ALTGR = 'ISO_Level3_Shift';

test.describe('AltGr', () => {
  test.skip(
    !process.env.CI && !process.env.DOCENT_E2E_X11,
    'sends X input and sets the layout: set DOCENT_E2E_X11=1 under xvfb-run',
  );

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    setLayout('dk');
    await setTestContent(testPage, PAGE_HTML);
    await testPage.click('#field');
    focusBrowser();
    await clearPendingActions(serviceWorker);
  });

  test.afterEach(() => {
    releaseModifiers();
    setLayout('us');
  });

  const keyModifiers = async (serviceWorker, page) => {
    await waitForActionsToSettle(serviceWorker, page);
    return (await getPendingActions(serviceWorker))
      .filter((a) => a.type === 'key')
      .map((a) => [a.key, a.modifiers]);
  };

  const mods = (m) => ({
    ctrl: false,
    shift: false,
    alt: false,
    meta: false,
    alt_graph: false,
    ...m,
  });

  test('AltGr with a key that gives no character is written alt_graph, not ctrl and alt', async ({
    testPage,
    serviceWorker,
  }) => {
    keyDown(ALTGR);
    press('Home');
    keyUp(ALTGR);
    expect(await keyModifiers(serviceWorker, testPage)).toEqual([
      ['Home', mods({ alt_graph: true })],
    ]);
  });

  test('a character typed with AltGr enters the field as text', async ({
    testPage,
    serviceWorker,
  }) => {
    keyDown(ALTGR);
    press('e');
    keyUp(ALTGR);
    await expect(testPage.locator('#field')).toHaveValue('€');
    // The typing ends when the focus leaves the field.
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => [a.type, a.value ?? a.element.id])).toEqual([
      ['type', '€'],
      ['click', 'btn'],
    ]);
  });

  test('a click with AltGr held is written alt_graph', async ({ testPage, serviceWorker }) => {
    keyDown(ALTGR);
    await click(testPage, '#btn');
    keyUp(ALTGR);
    await waitForActionsToSettle(serviceWorker, testPage);
    const clicks = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'click');
    expect(clicks.map((a) => [a.element.id, a.modifiers])).toEqual([
      ['btn', mods({ alt_graph: true })],
    ]);
  });

  for (const [held, keysym, field] of [
    ['Ctrl', 'Control_L', 'ctrl'],
    ['Alt', 'Alt_L', 'alt'],
  ]) {
    test(`${held} and then AltGr are written ${field} and alt_graph`, async ({
      testPage,
      serviceWorker,
    }) => {
      keyDown(keysym);
      keyDown(ALTGR);
      press('Home');
      keyUp(ALTGR);
      keyUp(keysym);
      expect(await keyModifiers(serviceWorker, testPage)).toEqual([
        ['Home', mods({ [field]: true, alt_graph: true })],
      ]);
    });

    test(`a click with ${held} and then AltGr held is written ${field} and alt_graph`, async ({
      testPage,
      serviceWorker,
    }) => {
      keyDown(keysym);
      keyDown(ALTGR);
      await click(testPage, '#btn');
      keyUp(ALTGR);
      keyUp(keysym);
      await waitForActionsToSettle(serviceWorker, testPage);
      const clicks = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'click');
      expect(clicks.map((a) => [a.element.id, a.modifiers])).toEqual([
        ['btn', mods({ [field]: true, alt_graph: true })],
      ]);
    });
  }

  test('Ctrl and Alt held together are written ctrl and alt, not alt_graph', async ({
    testPage,
    serviceWorker,
  }) => {
    keyDown('Control_L');
    keyDown('Alt_L');
    press('Home');
    keyUp('Alt_L');
    keyUp('Control_L');
    expect(await keyModifiers(serviceWorker, testPage)).toEqual([
      ['Home', mods({ ctrl: true, alt: true })],
    ]);
  });

  test('the right Alt on a layout with no AltGr is written alt', async ({
    testPage,
    serviceWorker,
  }) => {
    setLayout('us');
    keyDown('Alt_R');
    press('Home');
    keyUp('Alt_R');
    expect(await keyModifiers(serviceWorker, testPage)).toEqual([['Home', mods({ alt: true })]]);
  });
});
