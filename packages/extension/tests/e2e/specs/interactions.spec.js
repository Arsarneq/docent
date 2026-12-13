/**
 * Interactions Tests
 *
 * Verifies capture of file uploads, drag & drop, iframes, form submission,
 * contenteditable, password masking, double-click, shadow DOM, and
 * programmatic variants of each.
 */

import {
  test,
  expect,
  getPendingActions,
  clearPendingActions,
  waitForActionsToSettle,
  setTestContent,
  startRecordingFromAPage,
  knownDefect,
} from '../helpers/extension-fixture.js';

test.describe('File Upload', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <input id="file-user" type="file">
    <button id="btn">Button</button>
    <input id="file-prog" type="file">
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('user file upload produces file_upload action', async ({ testPage, serviceWorker }) => {
    const [fileChooser] = await Promise.all([
      testPage.waitForEvent('filechooser'),
      testPage.click('#file-user'),
    ]);
    await fileChooser.setFiles({
      name: 'test.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello'),
    });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    // User clicked the file input (click) and selected a file (file_upload).
    expect(types).toEqual(['click', 'file_upload']);
    const fileAction = actions.find((a) => a.type === 'file_upload');
    expect(fileAction.files[0].name).toBe('test.txt');
  });

  test('programmatic file assignment should NOT be captured', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          const dt = new DataTransfer();
          dt.items.add(new File(['content'], 'fake.txt', { type: 'text/plain' }));
          document.getElementById('file-prog').files = dt.files;
          document
            .getElementById('file-prog')
            .dispatchEvent(new Event('change', { bubbles: true }));
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  // Regression: #905 — a file picked through an input inside a label, a
  // button, a link or a button-role element was not written.
  // https://github.com/Arsarneq/docent/issues/905
  // A file input wrapped in a label, a button, a link or an element with the
  // button role, and one with a label set apart from it: the person's click on
  // the label, or on the input inside the other wrappers, opens the chooser,
  // and the file the person picks is written (ECP-12, the input saw a click
  // the person made). The bare input above is the control.
  for (const [wrapper, html, clickOn] of [
    [
      'inside a label',
      '<label id="w">Upload <input id="f" type="file" style="display:none"></label>',
      '#w',
    ],
    [
      'inside a button',
      '<button id="w" style="width:300px;height:60px"><input id="f" type="file"></button>',
      '#f',
    ],
    [
      'inside a link',
      '<a id="w" href="#" style="display:block;width:300px;height:60px"><input id="f" type="file"></a>',
      '#f',
    ],
    [
      'inside an element with the button role',
      '<div id="w" role="button" style="width:300px;height:60px"><input id="f" type="file"></div>',
      '#f',
    ],
    [
      'with a label set apart from it',
      '<label id="w" for="f">Upload</label><p>Between</p><input id="f" type="file" style="display:none">',
      '#w',
    ],
  ]) {
    test(`regression_905_a_file_picked_through_an_input_${wrapper.replaceAll(' ', '_')}_is_written_as_file_upload`, async ({
      testPage,
      serviceWorker,
    }) => {
      await setTestContent(testPage, `<!DOCTYPE html><html><body>${html}</body></html>`);
      await clearPendingActions(serviceWorker);
      const [fileChooser] = await Promise.all([
        testPage.waitForEvent('filechooser'),
        testPage.click(clickOn),
      ]);
      await fileChooser.setFiles({
        name: 'test.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello'),
      });
      await waitForActionsToSettle(serviceWorker, testPage);

      const actions = await getPendingActions(serviceWorker);
      expect(actions.map((a) => [a.type, a.files?.map((f) => f.name) ?? null])).toEqual([
        ['click', null],
        ['file_upload', ['test.txt']],
      ]);
    });
  }
});

test.describe('Drag and Drop', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <div id="source" draggable="true" style="width:100px;height:100px;background:#ccc;">Drag</div>
    <div id="target" style="width:200px;height:200px;background:#eee;margin-top:20px;">Drop here</div>
    <div id="plain" style="width:200px;height:100px;background:#ddd;">No drop target</div>
    <button id="btn">Button</button>
  </body></html>`;

  // The page makes #target a drop target by cancelling its dragover, as a
  // page does in HTML drag and drop; #plain is no drop target. Each drop the
  // page gets is kept, by its target's id.
  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.evaluate(() => {
      window.pageDrops = [];
      document.getElementById('target').addEventListener('dragover', (e) => e.preventDefault());
      document.addEventListener('drop', (e) => window.pageDrops.push(e.target.id));
    });
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('user drag and drop produces drag_start and drop actions', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.dragAndDrop('#source', '#target');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['drag_start', 'drop']);
    expect(await testPage.evaluate(() => window.pageDrops)).toEqual(['target']);
  });

  // Regression: #881 — the recorder cancelled every dragover while a drag was
  // in flight, so the page got a drop on an element it never made a drop
  // target. The page gets a drop only on a drop target, as with no recording
  // (core CP-20), and a drag released elsewhere writes its drag_start alone: the
  // browser tells the drag's end the same way for a release there and for an
  // Escape (ECP-12).
  // https://github.com/Arsarneq/docent/issues/881
  test('regression_881_a_drag_released_over_no_drop_target_gives_the_page_no_drop', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.dragAndDrop('#source', '#plain');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(await testPage.evaluate(() => window.pageDrops)).toEqual([]);
    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => a.type)).toEqual(['drag_start']);
  });

  // Regression: #715 — a right-click was written at the browser's menu
  // request, which comes at the press or at the release as the system has it;
  // the desktop writes it at the press.
  // https://github.com/Arsarneq/docent/issues/715
  test('regression_715_a_right_click_is_written_at_the_press_of_the_button', async ({
    testPage,
    serviceWorker,
  }) => {
    // The page keeps the menu request from every later listener, so only the
    // press can have written the action; Shift is let go before the release.
    await testPage.evaluate(() => {
      window.addEventListener('contextmenu', (e) => e.stopImmediatePropagation(), true);
    });
    const box = await testPage.locator('#btn').boundingBox();
    await testPage.mouse.move(box.x + 5, box.y + 5);
    await testPage.keyboard.down('Shift');
    await testPage.mouse.down({ button: 'right' });
    await testPage.waitForTimeout(100);
    const atThePress = (await getPendingActions(serviceWorker)).filter(
      (a) => a.type === 'right_click',
    );
    await testPage.keyboard.up('Shift');
    await testPage.mouse.up({ button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(atThePress.map((a) => [a.modifiers.shift, a.element.id])).toEqual([[true, 'btn']]);
    const all = (await getPendingActions(serviceWorker)).filter((a) => a.type === 'right_click');
    expect(all).toHaveLength(1);
  });

  test('regression_715_a_right_click_is_written_once_when_the_menu_request_follows', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#btn', { button: 'right' });
    await testPage.click('#btn', { button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.filter((a) => a.type === 'right_click')).toHaveLength(2);
  });

  test('regression_715_another_button_pressed_while_the_right_one_is_down_adds_no_right_click', async ({
    testPage,
    serviceWorker,
  }) => {
    const box = await testPage.locator('#btn').boundingBox();
    await testPage.mouse.move(box.x + 5, box.y + 5);
    await testPage.mouse.down({ button: 'right' });
    await testPage.mouse.down({ button: 'left' });
    await testPage.mouse.up({ button: 'left' });
    await testPage.mouse.up({ button: 'right' });
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.filter((a) => a.type === 'right_click')).toHaveLength(1);
  });

  test('regression_239_a_click_and_a_right_click_state_the_modifiers_held', async ({
    testPage,
    serviceWorker,
  }) => {
    // A Ctrl+click and a plain click were recorded alike.
    await testPage.click('#btn', { modifiers: ['Control'] });
    await testPage.click('#btn', { modifiers: ['Shift', 'Alt'], button: 'right' });
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const none = { ctrl: false, shift: false, alt: false, meta: false, alt_graph: false };
    expect(
      actions
        .filter((a) => a.type === 'click' || a.type === 'right_click')
        .map((a) => [a.type, a.modifiers]),
    ).toEqual([
      ['click', { ...none, ctrl: true }],
      ['right_click', { ...none, shift: true, alt: true }],
      ['click', none],
    ]);
  });

  test('regression_239_a_drag_and_its_drop_state_the_modifiers_held', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.keyboard.down('Shift');
    await testPage.dragAndDrop('#source', '#target');
    await testPage.keyboard.up('Shift');
    await testPage.dragAndDrop('#source', '#target');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const none = { ctrl: false, shift: false, alt: false, meta: false, alt_graph: false };
    expect(
      actions
        .filter((a) => a.type === 'drag_start' || a.type === 'drop')
        .map((a) => [a.type, a.modifiers]),
    ).toEqual([
      ['drag_start', { ...none, shift: true }],
      ['drop', { ...none, shift: true }],
      ['drag_start', none],
      ['drop', none],
    ]);
  });

  test('regression_706_a_drag_names_the_key_held_at_its_start_and_none_is_known_down_from_then_on', async ({
    testPage,
    serviceWorker,
  }) => {
    // The browser sends the page no key events during a drag, so a release in
    // that time is never seen: from the start of the drag no key is known to
    // be down, at the drop included.
    await testPage.focus('#btn');
    await testPage.keyboard.down('ArrowDown');
    await testPage.dragAndDrop('#source', '#target');
    await testPage.click('#btn');
    await testPage.keyboard.up('ArrowDown');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(
      actions
        .filter((a) => ['drag_start', 'drop', 'click'].includes(a.type))
        .map((a) => [a.type, a.held_keys]),
    ).toEqual([
      ['drag_start', ['ArrowDown']],
      ['drop', []],
      ['click', []],
    ]);
  });

  test('programmatic drag events should NOT be captured', async ({ testPage, serviceWorker }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          const source = document.getElementById('source');
          const target = document.getElementById('target');
          source.dispatchEvent(
            new DragEvent('dragstart', {
              bubbles: true,
              cancelable: true,
              dataTransfer: new DataTransfer(),
            }),
          );
          target.dispatchEvent(
            new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              dataTransfer: new DataTransfer(),
            }),
          );
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  // Regression: #906 — after a drag whose source the page removed, a drop a
  // script sent was written as if the drag were still in flight.
  // https://github.com/Arsarneq/docent/issues/906
  // A drag the person started has ended once it is released in another
  // document, even when its source was removed during it and the end of the
  // drag reaches no document. A drop a script sends afterwards is no drop in a
  // drag the person started, and is not written (ECP-12). The control keeps
  // the source in the page.
  for (const [name, removeSource] of [
    ['its source kept', false],
    ['its source removed during the drag', true],
  ]) {
    test(`regression_906_after_a_drag_released_in_another_document_with_${name.replaceAll(' ', '_')}_a_script_drop_is_not_written`, async ({
      testPage,
      serviceWorker,
    }) => {
      await setTestContent(
        testPage,
        `<!DOCTYPE html><html><body>
        <div id="source" draggable="true" style="width:100px;height:100px;background:#ccc;">Drag</div>
        <iframe id="other" srcdoc="<div style='width:300px;height:200px;background:#eee'>other document</div>"
          style="width:320px;height:220px"></iframe>
        <div id="later" style="width:100px;height:50px;">Later</div>
        </body></html>`,
      );
      if (removeSource) {
        await testPage.evaluate(() => {
          document
            .getElementById('source')
            .addEventListener('dragstart', (e) => setTimeout(() => e.target.remove(), 0));
        });
      }
      await clearPendingActions(serviceWorker);
      const source = await testPage.locator('#source').boundingBox();
      const other = await testPage.locator('#other').boundingBox();
      await testPage.mouse.move(source.x + 50, source.y + 50);
      await testPage.mouse.down();
      await testPage.mouse.move(source.x + 60, source.y + 60, { steps: 3 });
      await testPage.mouse.move(other.x + 100, other.y + 100, { steps: 5 });
      await testPage.mouse.up();
      await waitForActionsToSettle(serviceWorker, testPage);
      expect(await testPage.locator('#source').count()).toBe(removeSource ? 0 : 1);

      await testPage.evaluate(() => {
        document
          .getElementById('later')
          .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true }));
      });
      await waitForActionsToSettle(serviceWorker, testPage);

      const actions = await getPendingActions(serviceWorker);
      expect(actions.map((a) => a.type)).toEqual(['drag_start']);
    });
  }
  // The same, released in the page itself over no drop target, with the
  // source removed during the drag: in the document, and inside an open
  // shadow root, where the document hears the drag start from the root's host.
  for (const [name, html] of [
    [
      'in the document',
      '<div id="source" draggable="true" style="width:100px;height:100px;background:#ccc;">Drag</div>',
    ],
    ['inside an open shadow root', '<div id="host"></div>'],
  ]) {
    test(`regression_906_after_a_drag_released_over_no_drop_target_with_its_source_removed_${name.replaceAll(' ', '_')}_a_script_drop_is_not_written`, async ({
      testPage,
      serviceWorker,
    }) => {
      await setTestContent(
        testPage,
        `<!DOCTYPE html><html><body>
        ${html}
        <div id="plain" style="width:200px;height:100px;background:#ddd;">No drop target</div>
        <div id="later" style="width:100px;height:50px;">Later</div>
        </body></html>`,
      );
      await testPage.evaluate(() => {
        const host = document.getElementById('host');
        if (host) {
          host.attachShadow({ mode: 'open' }).innerHTML =
            '<div id="source" draggable="true" style="width:100px;height:100px;background:#ccc;">Drag</div>';
        }
        const source = (host ? host.shadowRoot : document).getElementById('source');
        source.addEventListener('dragstart', () => setTimeout(() => source.remove(), 0));
      });
      await clearPendingActions(serviceWorker);
      const box = await testPage.locator('#source').boundingBox();
      const plain = await testPage.locator('#plain').boundingBox();
      await testPage.mouse.move(box.x + 50, box.y + 50);
      await testPage.mouse.down();
      await testPage.mouse.move(box.x + 60, box.y + 60, { steps: 3 });
      await testPage.mouse.move(plain.x + 50, plain.y + 50, { steps: 5 });
      await testPage.mouse.up();
      await waitForActionsToSettle(serviceWorker, testPage);
      expect(await testPage.locator('#source').count()).toBe(0);

      await testPage.evaluate(() => {
        document
          .getElementById('later')
          .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true }));
      });
      await waitForActionsToSettle(serviceWorker, testPage);

      const actions = await getPendingActions(serviceWorker);
      expect(actions.map((a) => a.type)).toEqual(['drag_start']);
    });
  }
});

test.describe('Iframe', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <iframe id="frame" srcdoc='<button id="iframe-btn" style="padding:1rem">Click inside iframe</button>' width="400" height="100"></iframe>
    <button id="btn">Outer button</button>
    <iframe id="frame-prog" srcdoc='<button id="prog-btn">Programmatic target</button>' width="400" height="80"></iframe>
    <iframe id="frame-nav" srcdoc="<p>Original</p>" width="400" height="60"></iframe>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(500);
    await clearPendingActions(serviceWorker);
  });

  test('click inside iframe is captured', async ({ testPage, serviceWorker }) => {
    const frame = testPage.frameLocator('#frame');
    await frame.locator('#iframe-btn').click();
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('programmatic click inside iframe should NOT be captured', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          const iframe = document.getElementById('frame-prog');
          const btn = iframe.contentDocument?.getElementById('prog-btn');
          if (btn) btn.click();
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });

  test('programmatic iframe navigation should NOT produce navigate action', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          document.getElementById('frame-nav').srcdoc = '<p>Navigated!</p>';
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });
});

test.describe('Contenteditable', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <div id="editable" contenteditable="true" style="border:1px solid #ccc;padding:0.5rem;min-height:2rem;"></div>
    <button id="blur-target">Blur</button>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('typing in contenteditable should produce a type action', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#editable');
    await clearPendingActions(serviceWorker);
    await testPage.type('#editable', 'hello');
    await testPage.click('#blur-target');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const typeActions = actions.filter((a) => a.type === 'type');
    // Ideal: typing in contenteditable should be captured as a type action.
    expect(typeActions.length).toBe(1);
    expect(typeActions[0].value).toContain('hello');
  });
});

test.describe('Contenteditable entries over the cap', () => {
  // Regression: #238 — a cut entry says it was cut, and how long it was.
  test('editing a contenteditable host holding more than 500 characters writes its first 500, marked as cut with its length', async ({
    testPage,
    serviceWorker,
  }) => {
    const before = 'a'.repeat(300) + 'c'.repeat(300);
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
      <html><body>
        <div id="editable" contenteditable="true" style="word-break:break-all;">${before}</div>
        <button id="blur-target">Blur</button>
      </body></html>`,
    );
    await testPage.waitForTimeout(200);
    await testPage.click('#editable');
    await testPage.keyboard.press('Control+End');
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.type('b');
    await testPage.click('#blur-target');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(await testPage.textContent('#editable')).toBe(before + 'b');
    const actions = await getPendingActions(serviceWorker);
    const values = actions.filter((a) => a.type === 'type').map((a) => a.value);
    expect(values.length).toBe(1);
    expect(values[0]).toBe('a'.repeat(300) + 'c'.repeat(200));
    const [entry] = actions.filter((a) => a.type === 'type');
    expect(entry.truncated).toBe(true);
    expect(entry.original_length).toBe(before.length + 1);
  });

  // Regression: #238 — an entry that fits the cap carries no mark.
  test('editing a contenteditable host holding 500 characters writes them whole, with no mark of a cut', async ({
    testPage,
    serviceWorker,
  }) => {
    const before = 'a'.repeat(300) + 'c'.repeat(199);
    await setTestContent(
      testPage,
      /* html */ `<!DOCTYPE html>
      <html><body>
        <div id="editable" contenteditable="true" style="word-break:break-all;">${before}</div>
        <button id="blur-target">Blur</button>
      </body></html>`,
    );
    await testPage.waitForTimeout(200);
    await testPage.click('#editable');
    await testPage.keyboard.press('Control+End');
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.type('b');
    await testPage.click('#blur-target');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const [entry] = actions.filter((a) => a.type === 'type');
    expect(entry.value).toBe(before + 'b');
    expect('truncated' in entry).toBe(false);
    expect('original_length' in entry).toBe(false);
  });
});

// The editing that ECP-12 lists as written with a caveat, or not written. Each
// open defect is pinned as one: the assertion of what a person entered is
// held failing in the way the entry states, so a fix turns the case red until
// the assertion is made plain and the entry leaves the list.
test.describe('Contenteditable and shadow-root entries ECP-12 lists', () => {
  /** The values of the written actions of `type`. */
  const valuesOf = (actions, type) => actions.filter((a) => a.type === type).map((a) => a.value);
  /** Whether the click on the blur button was written: the recorder heard the page. */
  const blurClickWritten = (actions) =>
    actions.some((a) => a.type === 'click' && a.element?.selector?.includes('blur-target'));

  for (const attribute of ['plaintext-only', 'TRUE']) {
    test(`editing a contenteditable="${attribute}" host writes no type`, async ({
      testPage,
      serviceWorker,
    }) => {
      await setTestContent(
        testPage,
        /* html */ `<!DOCTYPE html>
        <html><body>
          <div id="editable" contenteditable="${attribute}" style="min-height:2rem;"></div>
          <button id="blur-target">Blur</button>
        </body></html>`,
      );
      await testPage.waitForTimeout(200);
      await testPage.click('#editable');
      await clearPendingActions(serviceWorker);
      await testPage.keyboard.type('hello');
      await testPage.click('#blur-target');
      await waitForActionsToSettle(serviceWorker, testPage);

      expect(await testPage.textContent('#editable')).toBe('hello');
      const actions = await getPendingActions(serviceWorker);
      expect(blurClickWritten(actions)).toBe(true);
      await knownDefect('docent#853', 'Received array: []', () =>
        expect(valuesOf(actions, 'type')).toContain('hello'),
      );
    });
  }

  const SHADOW_HTML = (inner) => /* html */ `<!DOCTYPE html>
  <html><body>
    <button id="before">Before</button>
    <div id="host"></div>
    <button id="blur-target">Blur</button>
    <script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(inner)};
    </script>
  </body></html>`;

  test('editing a contenteditable host inside a shadow root writes no type', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      SHADOW_HTML('<div id="editable" contenteditable="true" style="min-height:2rem;"></div>'),
    );
    await testPage.waitForTimeout(200);
    const editable = testPage.locator('#host').locator('#editable');
    await editable.click();
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.type('hello');
    await testPage.click('#blur-target');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(await editable.textContent()).toBe('hello');
    const actions = await getPendingActions(serviceWorker);
    expect(blurClickWritten(actions)).toBe(true);
    await knownDefect('docent#853', 'Received array: []', () =>
      expect(valuesOf(actions, 'type')).toContain('hello'),
    );
  });

  for (const [field, html] of [
    ['an input', '<input id="field" type="text">'],
    ['a textarea', '<textarea id="field"></textarea>'],
  ]) {
    test(`a value committed in ${field} inside a shadow root writes no type`, async ({
      testPage,
      serviceWorker,
    }) => {
      await setTestContent(testPage, SHADOW_HTML(html));
      await testPage.waitForTimeout(200);
      const input = testPage.locator('#host').locator('#field');
      await input.click();
      await clearPendingActions(serviceWorker);
      await testPage.keyboard.type('hello');
      await testPage.click('#blur-target');
      await waitForActionsToSettle(serviceWorker, testPage);

      expect(await input.inputValue()).toBe('hello');
      const actions = await getPendingActions(serviceWorker);
      expect(blurClickWritten(actions)).toBe(true);
      await knownDefect('docent#710', 'Received array: []', () =>
        expect(valuesOf(actions, 'type')).toContain('hello'),
      );
    });
  }

  test('a value committed in a select inside a shadow root writes no select', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(
      testPage,
      SHADOW_HTML(
        '<select id="choice"><option value="a">A</option><option value="b">B</option></select>',
      ),
    );
    await testPage.waitForTimeout(200);
    await testPage.click('#before');
    await testPage.keyboard.press('Tab');
    const choice = testPage.locator('#host').locator('#choice');
    await expect(choice).toBeFocused();
    await clearPendingActions(serviceWorker);
    await testPage.keyboard.press('ArrowDown');
    await testPage.click('#blur-target');
    await waitForActionsToSettle(serviceWorker, testPage);

    expect(await choice.inputValue()).toBe('b');
    const actions = await getPendingActions(serviceWorker);
    expect(blurClickWritten(actions)).toBe(true);
    await knownDefect('docent#710', 'Received array: []', () =>
      expect(valuesOf(actions, 'select')).toContain('b'),
    );
  });
});

// Regression: #654 — a checkbox or radio click was recorded twice: the click,
// then a `type` whose value was the control's `value` attribute ("on"), not
// its checked state. The toggle is recorded by what the person did: the click,
// or the key whose press toggled it (#695).
// https://github.com/Arsarneq/docent/issues/654
test.describe('Checkbox and Radio', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <input id="box" type="checkbox">
    <input id="r1" type="radio" name="r" value="a">
    <input id="r2" type="radio" name="r" value="b">
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('regression_654_checkbox_and_radio_toggles_record_the_click_or_key_only', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#box'); // tick
    await testPage.click('#box'); // untick
    await testPage.keyboard.press('Space'); // tick from the keyboard
    await testPage.click('#r1');
    await testPage.keyboard.press('ArrowRight'); // moves the choice to r2
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => [a.type, a.element?.selector])).toEqual([
      ['click', '#box'],
      ['click', '#box'],
      ['key', '#box'], // Space, with no click beside it (#695)
      ['click', '#r1'],
      ['key', '#r1'], // the arrow key, with no click on r2 beside it (#695)
    ]);
  });
});

// Regression: #670 — a click on a label was recorded twice: the label's click,
// then the click the browser sends on to the labelled control, so a replay
// toggled a checkbox twice. The label's click is the one the person made.
// https://github.com/Arsarneq/docent/issues/670
test.describe('Label Click', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <input id="box" type="checkbox"><label id="for-box" for="box">Box</label>
    <label id="wrap"><input id="inner" type="checkbox"> <span id="wrap-text">Wrapped</span></label>
    <button id="btn" type="button">Go</button><label id="for-btn" for="btn">Button</label>
    <label id="role-wrap"><input id="role-box" type="checkbox"><span id="role-child" role="button">Role</span></label>
    <div id="host"></div>
    <script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
        '<input id="shadow-box" type="checkbox"><label for="shadow-box">Shadow</label>';
    </script>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('regression_670_a_label_click_records_one_click', async ({ testPage, serviceWorker }) => {
    await testPage.click('#for-box');
    await testPage.click('#wrap-text');
    await testPage.click('#for-btn');
    await testPage.click('#role-child'); // a label holding an interactive child
    await testPage.locator('#host').locator('label').click(); // a label in an open shadow root
    await testPage.click('#box'); // the control itself, still one click
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    expect(actions.map((a) => [a.type, a.element?.selector])).toEqual([
      ['click', '#for-box'],
      ['click', '#wrap'],
      ['click', '#for-btn'],
      ['click', '#role-child'],
      ['click', '#host'],
      ['click', '#box'],
    ]);
    expect(await testPage.isChecked('#box')).toBe(false); // ticked by the label, unticked directly
    expect(await testPage.isChecked('#inner')).toBe(true);
    expect(await testPage.isChecked('#role-box')).toBe(true);
    expect(await testPage.locator('#host').locator('input').isChecked()).toBe(true);
  });
});

test.describe('Password Masking', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <input id="password" type="password">
    <button id="btn">Blur</button>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('password value is masked in captured actions', async ({ testPage, serviceWorker }) => {
    await testPage.click('#password');
    await testPage.fill('#password', 'secret123');
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const typeActions = actions.filter((a) => a.type === 'type');
    // Ideal: 1 type action with masked value.
    expect(typeActions.length).toBe(1);
    expect(typeActions[0].value).toBe('••••••••');
    // No action should contain the raw password anywhere.
    const json = JSON.stringify(actions);
    expect(json).not.toContain('secret123');
  });
});

test.describe('Sensitive Field Masking', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <input id="cc" autocomplete="cc-number">
    <input id="ssn" name="ssn">
    <input id="user" name="username">
    <button id="btn">Blur</button>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('payment (autocomplete) + SSN (name) values are masked and flagged; a normal field is not', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#cc');
    await testPage.fill('#cc', '4111111111111111');
    await testPage.click('#ssn');
    await testPage.fill('#ssn', '123-45-6789');
    await testPage.click('#user');
    await testPage.fill('#user', 'alice');
    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.filter((a) => a.type === 'type');

    // CC (autocomplete=cc-number) and SSN (name=ssn) → masked value, nulled text, redacted.
    const cc = types.find((a) => a.element?.id === 'cc');
    const ssn = types.find((a) => a.element?.name === 'ssn');
    expect(cc?.value).toBe('••••••••');
    expect(cc?.element.redacted).toBe(true);
    expect(cc?.element.text).toBe(null);
    expect(ssn?.value).toBe('••••••••');
    expect(ssn?.element.redacted).toBe(true);

    // Username → captured normally (no over-masking — Docent needs the fidelity).
    const user = types.find((a) => a.element?.name === 'username');
    expect(user?.value).toBe('alice');
    expect(user?.element.redacted).toBeUndefined();

    // No raw sensitive value leaks anywhere in the stored actions.
    const json = JSON.stringify(actions);
    expect(json).not.toContain('4111111111111111');
    expect(json).not.toContain('123-45-6789');
  });
});

test.describe('Double-Click', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <p id="text" style="padding:1rem;">Double-click this text.</p>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('double-click produces two click actions', async ({ testPage, serviceWorker }) => {
    await testPage.dblclick('#text');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    // Ideal: exactly 2 clicks, nothing else.
    expect(types).toEqual(['click', 'click']);
  });
});

test.describe('Shadow DOM', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <div id="host"></div>
    <script>
      const host = document.getElementById('host');
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<button id="shadow-btn" style="padding:1rem;">Shadow Button</button>';
    </script>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('click inside shadow DOM is captured', async ({ testPage, serviceWorker }) => {
    await testPage.locator('#host').locator('button').click();
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });
});

test.describe('Programmatic Right-Click', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <button id="btn">Click me</button>
    <p id="target">Right-click target</p>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('programmatic contextmenu dispatch should NOT be captured', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          document.getElementById('target').dispatchEvent(
            new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              clientX: 100,
              clientY: 100,
            }),
          );
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });
});

test.describe('Programmatic .click()', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <button id="btn">Trigger</button>
    <button id="hidden" style="display:none;">Hidden</button>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('programmatic element.click() should NOT be captured', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.evaluate(() => {
      document.getElementById('btn').addEventListener('click', () => {
        setTimeout(() => {
          document.getElementById('hidden').click();
        }, 200);
      });
    });

    await testPage.click('#btn');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    expect(types).toEqual(['click']);
  });
});

test.describe('Form Submission — User Action', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <form id="form" method="GET" action="">
      <input id="input" name="q" type="text" placeholder="Type then submit">
      <button id="submit" type="submit">Submit</button>
    </form>
  </body></html>`;

  test('user form submit via button click produces only click — navigate is a side-effect', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await testPage.fill('#input', 'test query');
    await clearPendingActions(serviceWorker);

    await testPage.click('#submit');
    await testPage.waitForTimeout(1000);
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    // The user clicked the submit button. That's the action.
    // The form navigation is the effect of clicking submit.
    expect(types).toEqual(['click']);
  });
});

test.describe('Contenteditable — Empty Attribute', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <div id="editable" contenteditable="" style="border:1px solid #ccc;padding:0.5rem;min-height:2rem;"></div>
    <button id="blur-target">Blur</button>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('typing in contenteditable="" should produce a type action', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.click('#editable');
    await clearPendingActions(serviceWorker);
    await testPage.type('#editable', 'world');
    await testPage.click('#blur-target');
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const typeActions = actions.filter((a) => a.type === 'type');
    expect(typeActions.length).toBe(1);
    expect(typeActions[0].value).toContain('world');
  });
});

test.describe('Return to Tab', () => {
  test('switching back to a tab produces context_switch', async ({
    testPage,
    serviceWorker,
    context,
  }) => {
    await setTestContent(testPage, '<html><body><p>Main</p></body></html>');
    await testPage.waitForTimeout(200);

    const otherPage = await context.newPage();
    await otherPage.goto('https://example.com');
    await otherPage.bringToFront();
    await testPage.waitForTimeout(300);
    await clearPendingActions(serviceWorker);

    // User switches back — this IS a user action.
    await testPage.bringToFront();
    await waitForActionsToSettle(serviceWorker, testPage);

    const actions = await getPendingActions(serviceWorker);
    const types = actions.map((a) => a.type);
    // Ideal: exactly 1 context_switch, nothing else.
    expect(types).toEqual(['context_switch']);

    await otherPage.close();
  });
});

// Regression: #998 — the text a drop put in a field was written as the
// field's `type` when the browser committed it, and so was the typing in that
// field afterwards. The drag is the person's action and the text its effect
// (core CP-21): the drop marks the field, which is written as its keys for the
// rest of the recording (ECP-15).
// https://github.com/Arsarneq/docent/issues/998
test.describe('A field that took a drop', () => {
  const PAGE_HTML = /* html */ `<!DOCTYPE html>
  <html><body>
    <div id="source" draggable="true" style="width:100px;height:40px;background:#ccc;">Drag</div>
    <input id="field" type="text" style="width:300px;height:30px;">
    <input id="secret" type="password" style="width:300px;height:30px;">
    <div id="rich" contenteditable="true" style="width:300px;height:30px;">hi</div>
    <p id="para">pick <span id="word">word</span> here</p>
    <button id="btn">Button</button>
  </body></html>`;

  // The drag carries text, which the browser enters in the field it is
  // dropped on.
  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.evaluate(() => {
      document
        .getElementById('source')
        .addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'dropped'));
    });
    await clearPendingActions(serviceWorker);
  });

  const written = async (serviceWorker, testPage) => {
    await waitForActionsToSettle(serviceWorker, testPage);
    return (await getPendingActions(serviceWorker)).map((a) => [a.type, a.key ?? a.value]);
  };

  test('regression_998_a_drop_of_text_into_a_field_writes_no_type', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.dragAndDrop('#source', '#field');
    await testPage.click('#btn');
    expect(await testPage.inputValue('#field')).toBe('dropped');
    expect(await written(serviceWorker, testPage)).toEqual([
      ['drag_start', undefined],
      ['drop', undefined],
      ['click', undefined],
    ]);
  });

  test('regression_998_typing_after_a_drop_is_written_as_keys', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.dragAndDrop('#source', '#field');
    await testPage.focus('#field');
    await testPage.keyboard.press('End');
    await testPage.keyboard.type('x');
    await testPage.click('#btn');
    expect(await testPage.inputValue('#field')).toBe('droppedx');
    expect(await written(serviceWorker, testPage)).toEqual([
      ['drag_start', undefined],
      ['drop', undefined],
      ['key', 'End'],
      ['key', 'x'],
      ['click', undefined],
    ]);
  });

  // A drop made while the recording is paused writes nothing and marks the
  // field: the typing after Resume is its keys (ECP-15). The recorder learns
  // of Pause and Resume from a storage watch, which the harness has no event
  // for: the wait is the one the #744 composition case takes.
  test('regression_998_a_drop_while_the_recording_is_paused_marks_the_field', async ({
    context,
    testPage,
    serviceWorker,
  }) => {
    const send = await startRecordingFromAPage(context, serviceWorker, testPage);
    expect((await send({ type: 'RECORDING_STOP' })).ok).toBe(true);
    await testPage.waitForTimeout(200);
    await testPage.dragAndDrop('#source', '#field');
    expect((await send({ type: 'RECORDING_START' })).ok).toBe(true);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
    await testPage.focus('#field');
    await testPage.keyboard.press('End');
    await testPage.keyboard.type('x');
    await testPage.click('#btn');
    expect(await testPage.inputValue('#field')).toBe('droppedx');
    expect(await written(serviceWorker, testPage)).toEqual([
      ['key', 'End'],
      ['key', 'x'],
      ['click', undefined],
    ]);
  });

  // Text dragged in from outside the page (another window): the field keeps
  // the focus through the drag, so nothing but the drop writes the autofill
  // ahead of the mark.
  test('regression_998_an_autofill_not_yet_written_is_written_ahead_of_a_drop', async ({
    testPage,
    serviceWorker,
    context,
  }) => {
    await testPage.focus('#field');
    const session = await context.newCDPSession(testPage);
    await session.send('Input.insertText', { text: 'filled' });
    const box = await testPage.locator('#field').boundingBox();
    const at = { x: box.x + box.width - 5, y: box.y + box.height / 2 };
    const data = { items: [{ mimeType: 'text/plain', data: 'dropped' }], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await session.send('Input.dispatchDragEvent', { type, ...at, data });
    }
    expect(await testPage.evaluate(() => document.activeElement.id)).toBe('field');
    await testPage.click('#btn');
    expect(await testPage.inputValue('#field')).toContain('dropped');
    expect(await written(serviceWorker, testPage)).toEqual([
      ['type', 'filled'],
      ['drop', undefined],
      ['click', undefined],
    ]);
  });

  test('regression_998_typing_after_a_drop_into_a_password_field_is_one_masked_type', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.dragAndDrop('#source', '#secret');
    await testPage.focus('#secret');
    await testPage.keyboard.press('End');
    await testPage.keyboard.type('ab');
    await testPage.click('#btn');
    expect(await testPage.inputValue('#secret')).toBe('droppedab');
    expect(await written(serviceWorker, testPage)).toEqual([
      ['drag_start', undefined],
      ['drop', undefined],
      ['key', 'End'],
      ['type', '••••••••'],
      ['click', undefined],
    ]);
  });

  test('regression_998_typing_after_a_drop_into_editable_content_is_written_as_keys', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.dragAndDrop('#source', '#rich');
    await testPage.focus('#rich');
    await testPage.keyboard.press('End');
    await testPage.keyboard.type('x');
    await testPage.click('#btn');
    expect(await testPage.textContent('#rich')).toContain('dropped');
    expect(await written(serviceWorker, testPage)).toEqual([
      ['drag_start', undefined],
      ['drop', undefined],
      ['key', 'End'],
      ['key', 'x'],
      ['click', undefined],
    ]);
  });

  // Text the person selects in a paragraph and drags onto the field.
  test('regression_998_selected_text_dragged_into_a_field_writes_no_type', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.dblclick('#word');
    expect(await testPage.evaluate(() => window.getSelection().toString())).toBe('word');
    await clearPendingActions(serviceWorker);
    await testPage.dragAndDrop('#word', '#field');
    await testPage.focus('#field');
    await testPage.keyboard.press('End');
    await testPage.keyboard.type('x');
    await testPage.click('#btn');
    expect(await testPage.inputValue('#field')).toBe('wordx');
    expect(await written(serviceWorker, testPage)).toEqual([
      ['drag_start', undefined],
      ['drop', undefined],
      ['key', 'End'],
      ['key', 'x'],
      ['click', undefined],
    ]);
  });
});
