/**
 * Side-Effect Capture Tests
 *
 * Verifies that programmatic (non-user) actions are NOT captured by the
 * extension. Each test performs a single user action (click) that triggers
 * a programmatic side-effect after a delay. Only the click should be captured.
 */

import {
  test,
  expect,
  getPendingActions,
  clearPendingActions,
  waitForActionsToSettle,
  setTestContent,
} from '../helpers/extension-fixture.js';

const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html><body>
  <button id="btn">Click me</button>
  <input id="input" type="text" placeholder="target">
  <input id="input2" type="text" placeholder="target2">
  <input id="input3" type="text" placeholder="target3">
  <select id="sel"><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>
  <div style="height: 3000px;"></div>
</body></html>`;

test.describe('Side-Effect Capture', () => {
  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('programmatic focus should not be captured', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => document.getElementById('input').focus(), 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('programmatic value change should not be captured', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          const input = document.getElementById('input');
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(input, 'programmatic!');
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('programmatic selection change should not be captured', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          const sel = document.getElementById('sel');
          sel.value = 'c';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('programmatic pushState should not be captured', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          history.pushState({}, '', '/programmatic-' + Date.now());
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('programmatic hash change should not be captured', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          window.location.hash = '#redirected-' + Date.now();
        }, 300);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('programmatic scroll should not be captured', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          window.scrollBy({ top: 500, behavior: 'instant' });
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test("a window a click's handler opens is introduced beside the click, and its scripted close is not written", async ({
    testPage,
    serviceWorker,
  }) => {
    // core CP-17: the window the page's code opens in the click's causal chain
    // is the click's establishment entry; its window.close() is the page's
    // effect, not written (extension ECP-8).
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          const w = window.open('about:blank', '_blank', 'width=200,height=200');
          if (w) setTimeout(() => w.close(), 500);
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage, 1000);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click', 'context_open']);
    expect(actions[1].opener_context_id).toBe(actions[0].context_id);
  });

  test('timer-based value updates should not be captured', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        const input = document.getElementById('input');
        input.focus();
        let i = 0;
        const interval = setInterval(() => {
          i++;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(input, i * 10 + '%');
          input.dispatchEvent(new Event('change', { bubbles: true }));
          if (i >= 10) clearInterval(interval);
        }, 100);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage, 1500);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('rapid programmatic focus moves should not be captured', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => document.getElementById('input').focus(), 100);
        setTimeout(() => document.getElementById('input2').focus(), 200);
        setTimeout(() => document.getElementById('input3').focus(), 300);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });
});

// A scroll the page makes by itself is no user action (core CP-6): it is
// written only where it begins while the person's own scroll input is in
// progress (extension ECP-12). Each page scroll below runs over several frames,
// so it fires several scroll events and its net movement clears the floor.
// https://github.com/Arsarneq/docent/issues/224
test.describe('Scrolls the page makes', () => {
  const SCROLL_PAGE = /* html */ `<!DOCTYPE html>
<html><body style="margin:0">
  <button id="btn">Click me</button>
  <div id="box" style="width:300px;height:200px;overflow-y:scroll"><div style="height:3000px">box</div></div>
  <div style="height:5000px"></div>
</body></html>`;

  // Scroll `target` (the page where it is null) down by 100 px a frame, `frames` times.
  const SCROLL_IN_FRAMES = ({ id, frames }) =>
    new Promise((resolve) => {
      const el = id ? document.getElementById(id) : document.scrollingElement;
      let n = 0;
      const step = () => {
        el.scrollTop += 100;
        if (++n < frames) window.requestAnimationFrame(step);
        else resolve(el.scrollTop);
      };
      window.requestAnimationFrame(step);
    });

  // Longer than the 300 ms a scroll takes to settle (SCROLL_DEBOUNCE): a
  // scroll still waiting would have been written by now.
  const SETTLED_MS = 1000;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, SCROLL_PAGE);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('regression_224_a_page_scroll_with_no_input_is_not_written', async ({
    testPage,
    serviceWorker,
  }) => {
    const top = await testPage.evaluate(SCROLL_IN_FRAMES, { id: null, frames: 10 });
    expect(top, 'precondition: the page scrolled past the floor').toBeGreaterThan(200);
    await testPage.waitForTimeout(SETTLED_MS);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual([]);
  });

  test('regression_224_a_container_scroll_with_no_input_is_not_written', async ({
    testPage,
    serviceWorker,
  }) => {
    const top = await testPage.evaluate(SCROLL_IN_FRAMES, { id: 'box', frames: 10 });
    expect(top, 'precondition: the box scrolled past the floor').toBeGreaterThan(200);
    await testPage.waitForTimeout(SETTLED_MS);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual([]);
  });

  test('regression_224_a_scroll_a_click_handler_makes_is_not_written', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate((scrollInFrames) => {
      const run = new Function(`return (${scrollInFrames})`)();
      document.getElementById('btn').addEventListener('click', () => {
        window.__docentTestScrolled = run({ id: null, frames: 10 });
      });
    }, SCROLL_IN_FRAMES.toString());
    await testPage.click('#btn');
    const top = await testPage.evaluate(() => window.__docentTestScrolled);
    expect(top, 'precondition: the page scrolled past the floor').toBeGreaterThan(200);
    await testPage.waitForTimeout(SETTLED_MS);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['click']);
  });

  test('a scroll the person makes with the wheel is written', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.mouse.move(400, 500);
    for (let i = 0; i < 5; i++) {
      await testPage.mouse.wheel(0, 100);
      await testPage.waitForTimeout(30);
    }
    await testPage.waitForTimeout(SETTLED_MS);
    const top = await testPage.evaluate(() => document.scrollingElement.scrollTop);
    expect(top, 'precondition: the wheel scrolled the page past the floor').toBeGreaterThan(200);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['scroll']);
    expect(actions[0].modifiers, 'no key was held at the wheel').toEqual({
      ctrl: false,
      shift: false,
      alt: false,
      meta: false,
      alt_graph: false,
    });
  });

  // A wheel turned with Shift held says so, whichever way the page then moved:
  // the scroll's modifiers are those held at its last scroll input.
  // https://github.com/Arsarneq/docent/issues/1096
  test('regression_1096_a_wheel_turned_with_shift_held_writes_shift', async ({
    testPage,
    serviceWorker,
  }) => {
    // Room to move either way, so the scroll clears the floor whichever axis
    // the browser gives a wheel turned with Shift held.
    await testPage.evaluate(() => {
      document.body.style.width = '6000px';
    });
    await testPage.mouse.move(400, 500);
    await testPage.keyboard.down('Shift');
    for (let i = 0; i < 5; i++) {
      await testPage.mouse.wheel(0, 100);
      await testPage.waitForTimeout(30);
    }
    await testPage.waitForTimeout(SETTLED_MS);
    await testPage.keyboard.up('Shift');
    const moved = await testPage.evaluate(() =>
      Math.max(document.scrollingElement.scrollTop, document.scrollingElement.scrollLeft),
    );
    expect(moved, 'precondition: the wheel scrolled the page past the floor').toBeGreaterThan(200);
    const scrolls = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'scroll');
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0].modifiers).toEqual({
      ctrl: false,
      shift: true,
      alt: false,
      meta: false,
      alt_graph: false,
    });
  });

  // A key pressed after the scroll ends the scroll ahead of the key's own
  // action; the scroll keeps the keys held at its own input, not the key's.
  test('regression_1096_a_key_pressed_after_a_scroll_leaves_its_modifiers', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.mouse.move(400, 500);
    for (let i = 0; i < 5; i++) {
      await testPage.mouse.wheel(0, 100);
      await testPage.waitForTimeout(30);
    }
    await testPage.keyboard.press('Shift+KeyA');
    await testPage.waitForTimeout(SETTLED_MS);
    const scrolls = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'scroll');
    expect(scrolls, 'precondition: the wheel scroll is written').toHaveLength(1);
    expect(scrolls[0].modifiers.shift, 'Shift went down after the scroll').toBe(false);
  });

  // Scroll input made with other keys held ends the scroll, so each scroll
  // states the keys held at all of its input: Shift let go between the notches
  // makes two.
  test('regression_1096_a_change_in_the_keys_held_ends_the_scroll', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.body.style.width = '6000px';
    });
    await testPage.mouse.move(400, 500);
    await testPage.keyboard.down('Shift');
    for (let i = 0; i < 5; i++) {
      await testPage.mouse.wheel(0, 100);
      await testPage.waitForTimeout(30);
    }
    await testPage.keyboard.up('Shift');
    for (let i = 0; i < 5; i++) {
      await testPage.mouse.wheel(0, 100);
      await testPage.waitForTimeout(30);
    }
    await testPage.waitForTimeout(SETTLED_MS);
    const scrolls = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'scroll');
    expect(scrolls.map((a) => a.modifiers?.shift)).toEqual([true, false]);
  });

  // A key that scrolls is scroll input too: Shift+Space scrolls the page up.
  test('regression_1096_a_scroll_by_a_key_states_its_modifiers', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.scrollingElement.scrollTop = 3000;
    });
    await testPage.mouse.click(600, 300);
    await testPage.waitForTimeout(SETTLED_MS);
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.press('Shift+Space');
    await testPage.waitForTimeout(SETTLED_MS);
    const top = await testPage.evaluate(() => document.scrollingElement.scrollTop);
    expect(top, 'precondition: the key scrolled the page up past the floor').toBeLessThan(2800);
    const scrolls = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'scroll');
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0].modifiers.shift).toBe(true);
  });

  // A character typed into a sensitive field is never written under its own
  // name, so the keys held at it are not written on the scroll it causes
  // either: the scroll a page makes in answer to it states no modifiers.
  test('a scroll that answers a character typed into a sensitive field states no modifiers', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate((scrollInFrames) => {
      const run = new Function(`return (${scrollInFrames})`)();
      const pw = document.createElement('input');
      pw.type = 'password';
      pw.id = 'pw';
      pw.addEventListener('keydown', (e) => {
        if (e.key === 'A') run({ id: null, frames: 10 });
      });
      document.body.prepend(pw);
    }, SCROLL_IN_FRAMES.toString());
    await testPage.focus('#pw');
    await testPage.waitForTimeout(SETTLED_MS);
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.press('Shift+KeyA');
    await testPage.waitForTimeout(SETTLED_MS);
    const top = await testPage.evaluate(() => document.scrollingElement.scrollTop);
    expect(top, 'precondition: the page scrolled past the floor').toBeGreaterThan(200);
    const scrolls = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'scroll');
    expect(scrolls, 'precondition: the scroll the key caused is written').toHaveLength(1);
    expect(scrolls[0]).not.toHaveProperty('modifiers');
  });

  // A held key's repeat is no new press: the scroll a character held down in a
  // sensitive field answers stays one scroll, stating no modifiers.
  test('a scroll that answers a character held down in a sensitive field stays one scroll', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate((scrollInFrames) => {
      const run = new Function(`return (${scrollInFrames})`)();
      const pw = document.createElement('input');
      pw.type = 'password';
      pw.id = 'pw';
      pw.addEventListener('keydown', (e) => {
        if (!e.repeat) run({ id: null, frames: 30 });
      });
      document.body.prepend(pw);
    }, SCROLL_IN_FRAMES.toString());
    await testPage.focus('#pw');
    await testPage.waitForTimeout(SETTLED_MS);
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.down('KeyA');
    for (let i = 0; i < 5; i++) {
      await testPage.waitForTimeout(40);
      await testPage.keyboard.down('KeyA');
    }
    await testPage.keyboard.up('KeyA');
    await testPage.waitForTimeout(SETTLED_MS);
    const scrolls = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'scroll');
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]).not.toHaveProperty('modifiers');
  });

  test("a scroll the person makes by dragging a container's scrollbar is written", async ({
    testPage,
    serviceWorker,
  }) => {
    const box = await testPage.locator('#box').boundingBox();
    const inner = await testPage.evaluate(() => document.getElementById('box').clientWidth);
    expect(box.width - inner, 'precondition: the box shows a scrollbar').toBeGreaterThan(0);
    const x = box.x + (box.width + inner) / 2;
    await testPage.mouse.move(x, box.y + 20);
    await testPage.mouse.down();
    await testPage.mouse.move(x, box.y + 120, { steps: 10 });
    await testPage.mouse.up();
    await testPage.waitForTimeout(SETTLED_MS);
    const top = await testPage.evaluate(() => document.getElementById('box').scrollTop);
    expect(top, 'precondition: the drag scrolled the box past the floor').toBeGreaterThan(200);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.filter((a) => a.type === 'scroll')).toHaveLength(1);
  });

  test("a scroll the person makes by dragging the page's scrollbar is written", async ({
    testPage,
    serviceWorker,
  }) => {
    const { width, inner } = await testPage.evaluate(() => ({
      width: window.innerWidth,
      inner: document.documentElement.clientWidth,
    }));
    expect(width - inner, 'precondition: the page shows a scrollbar').toBeGreaterThan(0);
    const x = (width + inner) / 2;
    await testPage.mouse.move(x, 20);
    await testPage.mouse.down();
    await testPage.mouse.move(x, 120, { steps: 10 });
    await testPage.mouse.up();
    await testPage.waitForTimeout(SETTLED_MS);
    const top = await testPage.evaluate(() => document.scrollingElement.scrollTop);
    expect(top, 'precondition: the drag scrolled the page past the floor').toBeGreaterThan(200);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['scroll']);
  });
});
