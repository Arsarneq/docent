/**
 * Role, name and label locators (docent#211)
 *
 * The browser gives a content script neither the role nor the name its
 * accessibility tree holds, so the extension derives both by the rules the
 * session-format document states ("Role, name and label on the extension").
 * This spec clicks authored elements and compares what was recorded with
 * the browser's own accessibility tree, read here through the DevTools
 * protocol: wherever the rules give a `role_name`, it is the role and the
 * name the browser holds, save the cases the document names as left out,
 * which state what the browser says instead.
 */

import {
  test,
  expect,
  getPendingActions,
  clearPendingActions,
  waitForActionsToSettle,
  setTestContent,
} from '../helpers/extension-fixture.js';

/**
 * Each case: the element's id, its markup, and `from`, the naming rule
 * expected (null: no `role_name`). `browser` states what the browser's tree
 * holds where the rules leave it: `{ role, name }`, and `written` then states
 * the `{ role, name }` the rules give instead.
 */
const CASES = [
  ['btn-content', '<button id="btn-content">Save draft</button>', 'content'],
  [
    'btn-aria-label',
    '<button id="btn-aria-label" aria-label="Close dialog">x</button>',
    'aria-label',
  ],
  [
    'btn-labelledby',
    '<span id="lb1">Delete</span><span id="lb2">invoice 7</span><button id="btn-labelledby" aria-labelledby="lb1 lb2">x</button>',
    'aria-labelledby',
  ],
  ['btn-title', '<button id="btn-title" title="Refresh"></button>', 'title'],
  ['btn-inline', '<button id="btn-inline"><span>Save</span><span>all</span></button>', 'content'],
  [
    'btn-hidden-parts',
    '<button id="btn-hidden-parts">Send<span aria-hidden="true"> x</span><span style="display:none"> y</span><span hidden> z</span><span style="visibility:hidden"> w</span></button>',
    'content',
  ],
  [
    'btn-img',
    '<button id="btn-img"><img alt="Search" width="10" height="10"> now</button>',
    'content',
  ],
  [
    'role-button-blocks',
    '<div id="role-button-blocks" role="button"><div>First</div><div>Second</div></div>',
    'content',
  ],
  ['link', '<a id="link" href="#x">Read more</a>', 'content'],
  ['input-for', '<label for="input-for">Email</label><input id="input-for" type="email">', 'label'],
  ['input-wrapped', '<label>City <input id="input-wrapped" value="Aarhus"></label>', 'label'],
  [
    'input-placeholder',
    '<input id="input-placeholder" placeholder="Search products">',
    'placeholder',
  ],
  ['input-title', '<input id="input-title" title="Zip code" placeholder="0000">', 'title'],
  ['input-submit', '<input id="input-submit" type="submit" value="Send order">', 'value'],
  ['input-button', '<input id="input-button" type="button" value="Add row">', 'value'],
  ['input-image', '<input id="input-image" type="image" alt="Go" src="data:,">', 'alt'],
  [
    'checkbox',
    '<input id="checkbox" type="checkbox"><label for="checkbox">Remember me</label>',
    'label',
  ],
  ['radio', '<label><input id="radio" type="radio" name="r"> Monthly</label>', 'label'],
  ['range', '<input id="range" type="range" aria-label="Volume">', 'aria-label'],
  ['number', '<label for="number">Quantity</label><input id="number" type="number">', 'label'],
  ['search', '<label for="search">Find</label><input id="search" type="search">', 'label'],
  [
    'password',
    '<label for="password">Password</label><input id="password" type="password">',
    'label',
  ],
  ['textarea', '<label for="textarea">Notes</label><textarea id="textarea"></textarea>', 'label'],
  [
    'select',
    '<label for="select">Country</label><select id="select"><option>Denmark</option><option>Greenland</option></select>',
    'label',
  ],
  [
    'select-multiple',
    '<label for="select-multiple">Toppings</label><select id="select-multiple" multiple><option>Cheese</option></select>',
    'label',
  ],
  ['img', '<img id="img" alt="Company logo" width="20" height="20" src="data:,">', 'alt'],
  ['heading', '<h2 id="heading">Order <em>summary</em></h2>', 'content'],
  ['listitem', '<ul><li id="listitem">An item</li></ul>', null],
  [
    'table',
    '<table id="table"><caption>Totals</caption><tr><th id="th-col">Month</th><th>Sum</th></tr><tr><th id="th-row" scope="row">May</th><td id="cell">42</td></tr></table>',
    'caption',
  ],
  ['th-col', null, 'content'],
  ['th-row', null, 'content'],
  ['cell', null, 'content'],
  [
    'gridcell',
    '<table role="grid"><tr><td>a</td><td id="gridcell">Cell text</td></tr></table>',
    'content',
  ],
  ['nav', '<nav id="nav" aria-label="Main menu">links</nav>', 'aria-label'],
  ['main', '<main id="main">Body text</main>', null],
  [
    'aside',
    '<h3 id="aside-h">Related</h3><aside id="aside" aria-labelledby="aside-h">more</aside>',
    'aria-labelledby',
  ],
  ['dialog', '<dialog id="dialog" open aria-label="Confirm delete">Sure?</dialog>', 'aria-label'],
  ['fieldset', '<fieldset id="fieldset"><legend>Delivery address</legend>x</fieldset>', 'legend'],
  [
    'progress',
    '<progress id="progress" aria-label="Upload" value="1" max="4"></progress>',
    'aria-label',
  ],
  ['meter', '<label for="meter">Disk use</label><meter id="meter" value="0.4"></meter>', 'label'],
  ['article', '<article id="article" aria-label="Post 1">text</article>', 'aria-label'],
  ['role-tab', '<div id="role-tab" role="tab">Settings</div>', 'content'],
  [
    'role-switch',
    '<div id="role-switch" role="switch" aria-checked="false">Dark mode</div>',
    'content',
  ],
  [
    'role-menuitem',
    '<div role="menu"><div id="role-menuitem" role="menuitem">Rename</div></div>',
    'content',
  ],
  [
    'role-textbox',
    '<div id="role-textbox" role="textbox" aria-label="Comment">typed</div>',
    'aria-label',
  ],
  [
    'svg',
    '<svg id="svg" role="img" width="20" height="20"><title>Sales chart</title><rect x="10" width="10" height="20"/></svg>',
    'svg-title',
  ],
  ['file', '<label for="file">Upload</label><input id="file" type="file">', 'label'],
  [
    'details',
    '<details id="details" aria-label="More"><summary>Sum</summary>x</details>',
    'aria-label',
  ],
  ['hr', '<hr id="hr" aria-label="Break" style="height:10px">', 'aria-label'],
  ['output', '<label for="output">Result</label><output id="output">5</output>', 'label'],
  [
    'datalist-input',
    '<input id="datalist-input" list="dl" aria-label="Pick"><datalist id="dl"><option value="a"></datalist>',
    'aria-label',
  ],
  ['dangling-list', '<input id="dangling-list" list="nope" aria-label="Pick too">', 'aria-label'],
  ['img-empty-alt', '<img id="img-empty-alt" alt="" width="20" height="20" src="data:,">', null],
  [
    'th-beside-data',
    '<table><tr><th id="th-beside-data">Name</th><td>v</td></tr></table>',
    'content',
  ],
  ['list', '<ul id="list" aria-label="Things"><li>a</li></ul>', 'aria-label'],
  [
    'role-option',
    '<div role="listbox" aria-label="L"><div id="role-option" role="option">Opt</div></div>',
    'content',
  ],
  ['figure', '<figure id="figure">pic<figcaption>Figure 1</figcaption></figure>', null],
  // The browser's tree holds a role here that is no ARIA role, so the rules give none.
  [
    'date',
    '<label for="date">Day</label><input id="date" type="date">',
    null,
    { role: 'Date', name: 'Day' },
  ],
  [
    'time',
    '<label for="time">At</label><input id="time" type="time">',
    null,
    { role: 'InputTime', name: 'At' },
  ],
  [
    'color',
    '<label for="color">Tint</label><input id="color" type="color">',
    null,
    { role: 'ColorWell', name: 'Tint' },
  ],
  [
    'summary',
    '<details><summary id="summary">Sum</summary>x</details>',
    null,
    { role: 'DisclosureTriangle', name: 'Sum' },
  ],
  [
    'th-alone',
    '<table><tr><th id="th-alone">Only</th></tr></table>',
    null,
    { role: 'LayoutTableCell', name: 'Only' },
  ],
  // Left out by the rules: what an entry control inside the element holds.
  [
    'holds-control',
    '<div id="holds-control" role="button">Amount <input value="250" aria-label="amount"> kr</div>',
    'content',
    { role: 'button', name: 'Amount 250 kr' },
    { role: 'button', name: 'Amount kr' },
  ],
  // Left out by the rules: text a style sheet generates.
  [
    'generated',
    '<style>#generated::before { content: "New: "; }</style><button id="generated">Message</button>',
    'content',
    { role: 'button', name: 'New: Message' },
    { role: 'button', name: 'Message' },
  ],
  // Left out by the rules: the element's own text where it names itself.
  [
    'names-self',
    '<button id="names-self" aria-labelledby="names-self ns-file">Delete</button><span id="ns-file">file.txt</span>',
    'aria-labelledby',
    { role: 'button', name: 'Delete file.txt' },
    { role: 'button', name: 'file.txt' },
  ],
  [
    'names-inside',
    '<button id="names-inside" aria-labelledby="ni-part">Open <span id="ni-part">report</span></button>',
    'content',
    { role: 'button', name: 'report' },
    { role: 'button', name: 'Open report' },
  ],
  [
    'names-holder',
    '<div id="nh-box">Row 4 <button id="names-holder" aria-labelledby="nh-box">Edit</button></div>',
    'aria-labelledby',
    { role: 'button', name: 'Row 4 Edit' },
    { role: 'button', name: 'Row 4' },
  ],
  // A label gives the button it holds its text less the button, as the browser does.
  ['label-holds', '<label>Key <button id="label-holds">copy</button></label>', 'label'],
  // Left out by the rules: the name the browser supplies itself.
  [
    'bare-submit',
    '<input id="bare-submit" type="submit">',
    null,
    { role: 'button', name: 'Submit' },
  ],
];

const PAGE_HTML = /* html */ `<!DOCTYPE html>
<html lang="en"><head><style>
  body > *, td, th, li { min-width: 24px; min-height: 12px; margin: 2px; }
  table, fieldset, figure, ul, details { padding: 6px; border-spacing: 6px; }
  dialog { position: static; }
  caption { caption-side: bottom; }
</style></head><body>
${CASES.map(([, html]) => html ?? '').join('\n')}
</body></html>`;

/** The browser's own role and name for the element, from its accessibility tree. */
async function browserRoleAndName(cdp, id) {
  const { result } = await cdp.send('Runtime.evaluate', {
    expression: `document.getElementById(${JSON.stringify(id)})`,
  });
  const { nodes } = await cdp.send('Accessibility.getPartialAXTree', {
    objectId: result.objectId,
    fetchRelatives: false,
  });
  const node = nodes[0];
  return { role: node.role?.value ?? null, name: node.name?.value ?? '', ignored: node.ignored };
}

/**
 * Act on the element as a person would and return the action recorded on it:
 * a click, or, where a click is written against the `label` holding the
 * element, a key pressed with the element in focus.
 */
async function actOn(testPage, serviceWorker, id) {
  const on = async () => {
    await waitForActionsToSettle(serviceWorker, testPage);
    return (await getPendingActions(serviceWorker)).find((a) => a.element?.id === id);
  };
  await testPage.locator(`#${id}`).click({ position: { x: 2, y: 2 }, force: true });
  const clicked = await on();
  if (clicked) return clicked;
  await testPage.locator(`#${id}`).press('F8');
  return on();
}

/** The tree names one role otherwise than ARIA does. */
const BROWSER_ROLE_NAMES = { image: 'img' };

test.describe('role_name against the browser accessibility tree', () => {
  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE_HTML);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  test('every recorded role and name is the browser’s, save the stated cases', async ({
    testPage,
    serviceWorker,
  }) => {
    test.setTimeout(180_000); // one settled action per case
    const cdp = await testPage.context().newCDPSession(testPage);
    await cdp.send('Accessibility.enable');
    const report = [];
    for (const [id, , from, browser, written] of CASES) {
      const inTree = await browserRoleAndName(cdp, id);
      await clearPendingActions(serviceWorker);
      const action = await actOn(testPage, serviceWorker, id);
      expect.soft(action, `${id}: an action captured on the element`).toBeTruthy();
      if (!action) continue;
      const recorded = (action.element.locators ?? []).find((l) => l.strategy === 'role_name');
      report.push({ id, from, recorded, inTree });
      const treeRole = BROWSER_ROLE_NAMES[inTree.role] ?? inTree.role;
      if (browser) {
        expect
          .soft({ role: treeRole, name: inTree.name }, `${id}: what the browser holds`)
          .toEqual(browser);
      }
      if (from === null) {
        expect.soft(recorded, `${id}: no role_name`).toBeUndefined();
        if (!browser) expect.soft(inTree.name, `${id}: the browser holds no name either`).toBe('');
        continue;
      }
      expect.soft(recorded, `${id}: role_name recorded`).toBeTruthy();
      if (!recorded) continue;
      expect.soft(recorded.name_from, `${id}: naming rule`).toBe(from);
      expect.soft(recorded.match_count, `${id}: measured unique`).toBe(1);
      expect.soft(recorded.match_index, `${id}: measured unique`).toBe(0);
      expect
        .soft({ role: recorded.role, name: recorded.name }, `${id}: the role and name written`)
        .toEqual(browser ? written : { role: treeRole, name: inTree.name });
    }
    if (process.env.ROLE_NAME_REPORT) console.log(JSON.stringify(report));
  });
});

test.describe('role_name and label on sensitive elements', () => {
  const MASK = '••••••••';
  const PAGE = /* html */ `<!DOCTYPE html>
  <html lang="en"><body>
    <label for="password">Password</label><input id="password" type="password">
    <label>Card number <input id="cc" autocomplete="cc-number" value="prefilled"></label>
    <div id="api-key" role="button" tabindex="0">sk-live-123</div>
    <input id="secret-button" type="button" value="tok-456">
    <div id="secret-self" role="button" tabindex="0" aria-labelledby="secret-self">sk-self-999</div>
    <div id="secret-part" role="button" tabindex="0" aria-labelledby="sp">key <span id="sp">sk-part-888</span></div>
    <label>Key <button id="secret-held">tok-held-789</button></label>
    <fieldset id="secret-group"><legend>grp-777</legend>x</fieldset>
    <div id="wrapper" role="button" tabindex="0">Comment: <span id="region" contenteditable="true" style="display:inline-block;min-width:80px;min-height:16px"></span></div>
  </body></html>`;

  test.beforeEach(async ({ testPage, serviceWorker }) => {
    await setTestContent(testPage, PAGE);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
  });

  const find = (actions, id, strategy) =>
    actions
      .filter((a) => a.element?.id === id)
      .flatMap((a) => a.element.locators ?? [])
      .filter((l) => l.strategy === strategy);

  test('a typed value is in no name and no label; labels of sensitive fields stay', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.locator('#password').click();
    await testPage.keyboard.type('hunter2secret');
    await testPage.locator('#cc').click();
    await testPage.keyboard.type('4111999911119999');
    await testPage.locator('#region').click();
    await testPage.keyboard.type('private words');
    await testPage.locator('#wrapper').click({ position: { x: 3, y: 3 } });
    await waitForActionsToSettle(serviceWorker, testPage);
    const actions = await getPendingActions(serviceWorker);

    const stored = JSON.stringify(actions);
    for (const typed of ['hunter2secret', '4111999911119999', 'prefilled']) {
      expect(stored, `"${typed}" is nowhere in the recording`).not.toContain(typed);
    }

    for (const entry of find(actions, 'password', 'label')) {
      expect(entry).toMatchObject({ mechanism: 'for', value: 'Password' });
      expect(entry.masked).toBeUndefined();
    }
    expect(find(actions, 'password', 'label').length).toBeGreaterThan(0);
    for (const entry of find(actions, 'password', 'role_name')) {
      expect(entry).toMatchObject({ role: 'textbox', name: 'Password', name_from: 'label' });
      expect(entry.masked).toBeUndefined();
    }
    expect(find(actions, 'password', 'role_name').length).toBeGreaterThan(0);

    const cc = find(actions, 'cc', 'label');
    expect(cc.length).toBeGreaterThan(0);
    for (const entry of cc)
      expect(entry).toMatchObject({ mechanism: 'wrapped', value: 'Card number' });

    // The wrapper holds what was typed in the region inside it: no name from its content.
    const wrapperClick = actions.findLast((a) => a.type === 'click' && a.element?.id === 'wrapper');
    expect(wrapperClick, 'the click on the wrapper').toBeTruthy();
    expect(find([wrapperClick], 'wrapper', 'role_name')).toEqual([]);
    for (const loc of actions.flatMap((a) => a.element?.locators ?? [])) {
      if (loc.strategy !== 'role_name' && loc.strategy !== 'label') continue;
      expect(JSON.stringify(loc)).not.toContain('private words');
    }
  });

  test('a name that is the own shown text of a sensitive element is masked in place', async ({
    testPage,
    serviceWorker,
  }) => {
    await testPage.locator('#api-key').click();
    await testPage.locator('#secret-button').click();
    await waitForActionsToSettle(serviceWorker, testPage);
    const actions = await getPendingActions(serviceWorker);

    expect(find(actions, 'api-key', 'role_name')).toEqual([
      {
        strategy: 'role_name',
        role: 'button',
        role_source: 'explicit',
        name: MASK,
        name_from: 'content',
        masked: true,
        match_count: 1,
        match_index: 0,
      },
    ]);
    expect(find(actions, 'secret-button', 'role_name')).toEqual([
      {
        strategy: 'role_name',
        role: 'button',
        role_source: 'implicit',
        name: MASK,
        name_from: 'value',
        masked: true,
        match_count: 1,
        match_index: 0,
      },
    ]);
    const stored = JSON.stringify(actions);
    expect(stored).not.toContain('sk-live-123');
    expect(stored).not.toContain('tok-456');
  });

  test('the own text of a sensitive element is in no name and no label, however it is labelled', async ({
    testPage,
    serviceWorker,
  }) => {
    for (const id of ['secret-self', 'secret-part', 'secret-held']) {
      await testPage.locator(`#${id}`).click();
    }
    await testPage.locator('#secret-group').click({ position: { x: 3, y: 3 } });
    await waitForActionsToSettle(serviceWorker, testPage);
    const actions = await getPendingActions(serviceWorker);

    for (const id of ['secret-self', 'secret-part', 'secret-held', 'secret-group']) {
      expect(
        actions.some((a) => a.element?.id === id),
        `an action on ${id}`,
      ).toBe(true);
    }
    const stored = JSON.stringify(actions);
    for (const shown of ['sk-self-999', 'sk-part-888', 'tok-held-789', 'grp-777']) {
      expect(stored, `"${shown}" is nowhere in the recording`).not.toContain(shown);
    }
    expect(find(actions, 'secret-held', 'label')).toEqual([
      { strategy: 'label', mechanism: 'wrapped', value: 'Key', match_count: 1, match_index: 0 },
    ]);
    expect(find(actions, 'secret-held', 'role_name')[0]).toMatchObject({
      name: 'Key',
      name_from: 'label',
    });
    expect(find(actions, 'secret-group', 'role_name')[0]).toMatchObject({
      name: MASK,
      name_from: 'legend',
      masked: true,
    });
  });
});

test.describe('label candidates and names shared by more than one element', () => {
  const PAGE = /* html */ `<!DOCTYPE html>
  <html lang="en"><body>
    <label for="mail">Email</label><label for="mail">Work</label><input id="mail">
    <span id="h1">Contact</span><input id="phone" aria-labelledby="h1">
    <button id="first">Remove</button><button id="second">Remove</button>
  </body></html>`;

  test('one label entry per label element, and the pair counts equal names of the role', async ({
    testPage,
    serviceWorker,
  }) => {
    await setTestContent(testPage, PAGE);
    await testPage.waitForTimeout(200);
    await clearPendingActions(serviceWorker);
    for (const id of ['mail', 'phone', 'second']) await testPage.locator(`#${id}`).click();
    await waitForActionsToSettle(serviceWorker, testPage);
    const actions = await getPendingActions(serviceWorker);
    const of = (id, strategy) =>
      actions
        .find((a) => a.type === 'click' && a.element?.id === id)
        .element.locators.filter((l) => l.strategy === strategy);

    expect(of('mail', 'label')).toEqual([
      { strategy: 'label', mechanism: 'for', value: 'Email', match_count: 1, match_index: 0 },
      { strategy: 'label', mechanism: 'for', value: 'Work', match_count: 1, match_index: 0 },
    ]);
    expect(of('mail', 'role_name')[0]).toMatchObject({ name: 'Email Work', name_from: 'label' });
    expect(of('phone', 'label')).toEqual([
      {
        strategy: 'label',
        mechanism: 'aria-labelledby',
        value: 'Contact',
        match_count: 1,
        match_index: 0,
      },
    ]);
    expect(of('second', 'role_name')).toEqual([
      {
        strategy: 'role_name',
        role: 'button',
        role_source: 'implicit',
        name: 'Remove',
        name_from: 'content',
        match_count: 2,
        match_index: 1,
      },
    ]);
  });
});
