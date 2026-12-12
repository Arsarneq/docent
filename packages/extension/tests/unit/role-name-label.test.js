/**
 * role-name-label.test.js — the `role_name` and `label` locator candidates
 * (docent#211): the role table, the naming rules, the text rule and what it
 * leaves out, the three label mechanisms and the measured pairs. The rules'
 * home is the session-format document, "Role, name and label on the
 * extension".
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { roleOf, nameOf, textOf, labelsOf, buildLocators } from '../../content/recorder-logic.js';
import { h, page } from '../../../shared/tests/unit/vector-measurement-dom.js';

const SVG = 'http://www.w3.org/2000/svg';
const byStrategy = (el, strategy) => buildLocators(el, '').filter((l) => l.strategy === strategy);

describe('roleOf: the role attribute', () => {
  it('takes the first token that is a listed role, lower-cased', () => {
    assert.deepEqual(roleOf(h('div', { role: 'Bogus BUTTON link' })), {
      role: 'button',
      source: 'explicit',
    });
  });

  it('gives no role when the first known token takes no name', () => {
    for (const role of ['presentation', 'none', 'generic', 'paragraph', 'presentation button']) {
      assert.equal(roleOf(h('button', { role })), null, role);
    }
  });

  it('falls back to the table when no token is known', () => {
    assert.deepEqual(roleOf(h('button', { role: 'bogus' })), {
      role: 'button',
      source: 'implicit',
    });
  });
});

describe('roleOf: the table', () => {
  const rows = [
    ['a', { href: '/x' }, 'link'],
    ['a', {}, null],
    ['area', { href: '/x' }, 'link'],
    ['button', {}, 'button'],
    ['input', { type: 'button' }, 'button'],
    ['input', { type: 'submit' }, 'button'],
    ['input', { type: 'reset' }, 'button'],
    ['input', { type: 'image' }, 'button'],
    ['input', { type: 'checkbox' }, 'checkbox'],
    ['input', { type: 'radio' }, 'radio'],
    ['input', { type: 'range' }, 'slider'],
    ['input', { type: 'number' }, 'spinbutton'],
    ['input', {}, 'textbox'],
    ['input', { type: 'TEXT' }, 'textbox'],
    ['input', { type: 'email' }, 'textbox'],
    ['input', { type: 'tel' }, 'textbox'],
    ['input', { type: 'url' }, 'textbox'],
    ['input', { type: 'madeup' }, 'textbox'],
    ['input', { type: 'search' }, 'searchbox'],
    ['input', { type: 'password' }, 'textbox'],
    ['input', { type: 'file' }, 'button'],
    ['input', { type: 'hidden' }, null],
    ['input', { type: 'date' }, null],
    ['input', { type: 'time' }, null],
    ['input', { type: 'color' }, null],
    ['textarea', {}, 'textbox'],
    ['select', {}, 'combobox'],
    ['select', { size: '1' }, 'combobox'],
    ['select', { multiple: '' }, 'listbox'],
    ['select', { size: '4' }, 'listbox'],
    ['option', {}, 'option'],
    ['optgroup', {}, 'group'],
    ['img', { alt: 'Logo' }, 'img'],
    ['img', {}, 'img'],
    ['img', { alt: '' }, null],
    ['h1', {}, 'heading'],
    ['h6', {}, 'heading'],
    ['ul', {}, 'list'],
    ['ol', {}, 'list'],
    ['menu', {}, 'list'],
    ['li', {}, 'listitem'],
    ['table', {}, 'table'],
    ['tr', {}, 'row'],
    ['td', {}, 'cell'],
    ['th', { scope: 'col' }, 'columnheader'],
    ['th', { scope: 'colgroup' }, 'columnheader'],
    ['th', { scope: 'row' }, 'rowheader'],
    ['th', { scope: 'rowgroup' }, 'rowheader'],
    ['nav', {}, 'navigation'],
    ['main', {}, 'main'],
    ['aside', {}, 'complementary'],
    ['dialog', {}, 'dialog'],
    ['article', {}, 'article'],
    ['figure', {}, 'figure'],
    ['hr', {}, 'separator'],
    ['fieldset', {}, 'group'],
    ['details', {}, 'group'],
    ['progress', {}, 'progressbar'],
    ['meter', {}, 'meter'],
    ['output', {}, 'status'],
    ['div', {}, null],
    ['span', {}, null],
    ['label', {}, null],
    ['summary', {}, null],
  ];
  for (const [tag, attrs, role] of rows) {
    it(`${tag} ${JSON.stringify(attrs)} is ${role}`, () => {
      const got = roleOf(h(tag, attrs));
      assert.deepEqual(got, role ? { role, source: 'implicit' } : null);
    });
  }

  it('a td is a gridcell under a table whose role is grid or treegrid', () => {
    for (const role of ['grid', 'treegrid']) {
      const td = h('td');
      page(h('table', { role }, h('tr', {}, td)));
      assert.equal(roleOf(td).role, 'gridcell');
    }
    const plain = h('td');
    page(h('div', { role: 'grid' }, h('table', {}, h('tr', {}, plain))));
    assert.equal(roleOf(plain).role, 'cell', 'the nearest table decides');
  });

  it('a text or search input is a combobox only where its list attribute names a datalist', () => {
    const text = h('input', { type: 'text', list: 'opts' });
    const search = h('input', { type: 'search', list: 'opts' });
    const dangling = h('input', { list: 'gone' });
    const wrongTag = h('input', { type: 'search', list: 'div' });
    const number = h('input', { type: 'number', list: 'opts' });
    page(
      text,
      search,
      dangling,
      wrongTag,
      number,
      h('datalist', { id: 'opts' }),
      h('div', { id: 'div' }),
    );
    assert.equal(roleOf(text).role, 'combobox');
    assert.equal(roleOf(search).role, 'combobox');
    assert.equal(roleOf(dangling).role, 'textbox');
    assert.equal(roleOf(wrongTag).role, 'searchbox');
    assert.equal(roleOf(number).role, 'spinbutton');
  });

  it('a th with no scope takes its role from the cells beside it', () => {
    const role = (th) => roleOf(th)?.role ?? null;
    const alone = h('th');
    page(h('table', {}, h('tr', {}, alone)));
    assert.equal(role(alone), null, 'the only cell of a one-row table heads nothing');

    const aloneInRow = h('th');
    page(h('table', {}, h('tr', {}, aloneInRow), h('tr', {}, h('td', {}, 'v'))));
    assert.equal(role(aloneInRow), 'columnheader');

    const between = h('th');
    page(h('table', {}, h('tr', {}, h('th'), between, h('th'))));
    assert.equal(role(between), 'columnheader');

    const first = h('th');
    page(h('table', {}, h('tr', {}, first, h('td', {}, 'v'))));
    assert.equal(role(first), 'rowheader', 'a data cell that holds something sits beside it');

    const last = h('th');
    page(h('table', {}, h('tr', {}, h('td', {}, h('img')), last)));
    assert.equal(role(last), 'rowheader');

    const besideEmpty = h('th');
    page(h('table', {}, h('tr', {}, besideEmpty, h('td', {}, '  '))));
    assert.equal(role(besideEmpty), 'columnheader');

    const edge = h('th');
    page(h('table', {}, h('tr', {}, edge, h('th'))));
    assert.equal(role(edge), 'columnheader');
  });

  it('an SVG element has no role from the table', () => {
    assert.equal(roleOf(h('a', { $ns: SVG, href: '/x' })), null);
  });
});

describe('textOf', () => {
  it('joins text nodes in document order', () => {
    assert.equal(textOf(h('button', {}, 'Save ', h('b', {}, 'all'), ' now')), 'Save all now');
  });

  it('gives nothing for hidden descendants, scripts and styles', () => {
    const el = h(
      'div',
      {},
      'A',
      h('span', { 'aria-hidden': 'true' }, 'x'),
      h('span', { hidden: '' }, 'x'),
      h('span', { $display: 'none' }, 'x'),
      h('span', { $visibility: 'hidden' }, 'x'),
      h('span', { $visibility: 'collapse' }, 'x'),
      h('script', {}, 'x'),
      h('style', {}, 'x'),
      h('template', {}, 'x'),
      h('noscript', {}, 'x'),
      'B',
    );
    page(el);
    assert.equal(textOf(el), 'AB');
  });

  it('keeps a descendant with aria-hidden="false"', () => {
    assert.equal(textOf(h('div', {}, h('span', { 'aria-hidden': 'false' }, 'x'))), 'x');
  });

  it('gives nothing for an entry control, whatever it holds', () => {
    const input = h('input', { type: 'text', value: 'attr-value' });
    input.value = 'typed secret';
    const area = h('textarea', {}, 'default text');
    area.value = 'typed secret';
    const el = h(
      'label',
      {},
      'Name ',
      input,
      area,
      h('select', {}, h('option', {}, 'One')),
      h('div', { contenteditable: 'true' }, 'typed secret'),
      h('div', { contenteditable: '' }, 'typed secret'),
      h('div', { role: 'textbox' }, 'typed secret'),
      h('div', { role: 'searchbox' }, 'typed secret'),
      h('div', { role: 'combobox' }, 'typed secret'),
      h('div', { role: 'listbox' }, 'typed secret'),
      h('div', { role: 'slider' }, '5'),
      h('div', { role: 'spinbutton' }, '5'),
      ' end',
    );
    assert.equal(textOf(el).replace(/\s+/g, ' '), 'Name end');
  });

  it('takes an img by its alt and an aria-label in place of content', () => {
    const el = h(
      'a',
      {},
      h('img', { alt: 'Home' }),
      h('span', { 'aria-label': 'page' }, 'ignored'),
      h('span', { 'aria-label': '  ' }, 'kept'),
      h('img', {}),
    );
    assert.equal(textOf(el).trim().replace(/\s+/g, ' '), 'Home page kept');
  });

  it('sets a child that is not displayed inline, and a br, off by spaces', () => {
    const el = h(
      'div',
      {},
      h('span', {}, 'in'),
      h('span', { $display: 'inline-block' }, 'line'),
      h('div', { $display: 'block' }, 'block'),
      'x',
      h('br'),
      'y',
    );
    page(el);
    assert.equal(textOf(el), 'inline block x y');
  });

  it('reads no style where the document gives none', () => {
    const el = h('div', {}, h('div', { $display: 'none' }, 'a'), 'b');
    assert.equal(textOf(el), 'ab');
  });
});

describe('nameOf: the rules in order', () => {
  it('1. aria-labelledby joins the named elements in the attribute order', () => {
    const el = h('button', { 'aria-labelledby': 'b missing a', 'aria-label': 'no' }, 'no');
    page(h('span', { id: 'a' }, 'World'), h('span', { id: 'b' }, 'Hello'), el);
    assert.deepEqual(nameOf(el, 'button'), { name: 'Hello World', from: 'aria-labelledby' });
  });

  it('1. a named element gives its aria-label, an img its alt, an entry control nothing', () => {
    const el = h('button', { 'aria-labelledby': 'a b c d' }, 'fallback');
    const input = h('input', { id: 'c', value: 'attr' });
    input.value = 'typed secret';
    page(
      h('span', { id: 'a', 'aria-label': 'Close' }, 'x'),
      h('img', { id: 'b', alt: 'dialog' }),
      input,
      h('div', { id: 'd', contenteditable: 'true' }, 'typed secret'),
      el,
    );
    assert.deepEqual(nameOf(el, 'button'), { name: 'Close dialog', from: 'aria-labelledby' });
  });

  it('1. a named element inside an editable region gives nothing', () => {
    const el = h('button', { 'aria-labelledby': 'a' }, 'Send');
    page(h('div', { contenteditable: 'true' }, h('span', { id: 'a' }, 'typed')), el);
    assert.deepEqual(nameOf(el, 'button'), { name: 'Send', from: 'content' });
  });

  it('2. aria-label, when aria-labelledby gives nothing', () => {
    const el = h('button', { 'aria-labelledby': 'gone', 'aria-label': ' Close  it ' }, 'x');
    page(el);
    assert.deepEqual(nameOf(el, 'button'), { name: 'Close it', from: 'aria-label' });
  });

  it('3. label elements, joined, before the content and the value attribute', () => {
    const input = h('input', { id: 'f', type: 'submit', value: 'Go' });
    page(h('label', { for: 'f' }, 'First'), h('label', { for: 'f' }, 'Second'), input);
    assert.deepEqual(nameOf(input, 'button'), { name: 'First Second', from: 'label' });
  });

  it('3. the value attribute of a button input, never its value property', () => {
    for (const type of ['button', 'submit', 'reset']) {
      const input = h('input', { type, value: 'Send' });
      input.value = 'changed by script';
      assert.deepEqual(nameOf(input, 'button'), { name: 'Send', from: 'value' }, type);
    }
    const bare = h('input', { type: 'submit' });
    bare.value = 'Submit';
    assert.equal(nameOf(bare, 'button'), null);
    const text = h('input', { type: 'text', value: 'prefilled' });
    assert.equal(nameOf(text, 'textbox'), null);
  });

  it('3. alt for an img, an area and an image input', () => {
    assert.deepEqual(nameOf(h('img', { alt: 'Logo' }), 'img'), { name: 'Logo', from: 'alt' });
    assert.deepEqual(nameOf(h('area', { href: '/', alt: 'North' }), 'link'), {
      name: 'North',
      from: 'alt',
    });
    assert.deepEqual(nameOf(h('input', { type: 'image', alt: 'Search' }), 'button'), {
      name: 'Search',
      from: 'alt',
    });
    assert.equal(nameOf(h('div', { role: 'img', alt: 'no' }), 'img'), null);
  });

  it('3. the first legend and caption child', () => {
    assert.deepEqual(
      nameOf(h('fieldset', {}, h('legend', {}, 'Address'), h('legend', {}, 'no')), 'group'),
      { name: 'Address', from: 'legend' },
    );
    assert.deepEqual(nameOf(h('table', {}, h('caption', {}, 'Totals')), 'table'), {
      name: 'Totals',
      from: 'caption',
    });
    assert.equal(nameOf(h('figure', {}, h('figcaption', {}, 'Fig 1')), 'figure'), null);
    assert.equal(nameOf(h('div', { role: 'group' }, h('legend', {}, 'no')), 'group'), null);
  });

  it('3. the title child of an SVG element', () => {
    const svg = h('svg', { $ns: SVG, role: 'img' }, h('title', { $ns: SVG }, 'Chart'));
    assert.deepEqual(nameOf(svg, 'img'), { name: 'Chart', from: 'svg-title' });
    assert.equal(nameOf(h('div', { role: 'img' }, h('title', {}, 'no')), 'img'), null);
  });

  it('4. content, for the roles named from content only', () => {
    const named = [
      'button',
      'cell',
      'checkbox',
      'columnheader',
      'gridcell',
      'heading',
      'link',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'option',
      'radio',
      'row',
      'rowheader',
      'switch',
      'tab',
      'tooltip',
      'treeitem',
    ];
    for (const role of named) {
      assert.deepEqual(
        nameOf(h('div', { role }, ' Save\n all '), role),
        { name: 'Save all', from: 'content' },
        role,
      );
    }
    for (const role of ['textbox', 'list', 'group', 'dialog', 'navigation', 'img', 'table']) {
      assert.equal(nameOf(h('div', { role }, 'Words'), role), null, role);
    }
  });

  it('4. never the content of an element that holds what a person entered', () => {
    const wrapper = h(
      'div',
      { role: 'button' },
      'Comment: ',
      h('div', { contenteditable: 'true' }, 'private words'),
    );
    assert.equal(nameOf(wrapper, 'button'), null);
    const titled = h(
      'div',
      { role: 'button', title: 'Comment box' },
      h('div', { contenteditable: 'true' }, 'private'),
    );
    assert.deepEqual(nameOf(titled, 'button'), { name: 'Comment box', from: 'title' });
    const inside = h('span', { role: 'button', contenteditable: 'false' }, 'chip');
    h('div', { contenteditable: 'true' }, 'typed ', inside);
    assert.equal(nameOf(inside, 'button'), null);
  });

  it('5. title, then 6. placeholder on an input or a textarea', () => {
    assert.deepEqual(nameOf(h('input', { title: 'T', placeholder: 'P' }), 'textbox'), {
      name: 'T',
      from: 'title',
    });
    assert.deepEqual(nameOf(h('input', { placeholder: 'Search…' }), 'textbox'), {
      name: 'Search…',
      from: 'placeholder',
    });
    assert.deepEqual(nameOf(h('textarea', { placeholder: 'Notes' }), 'textbox'), {
      name: 'Notes',
      from: 'placeholder',
    });
    assert.equal(nameOf(h('div', { role: 'textbox', placeholder: 'no' }), 'textbox'), null);
  });

  it('gives no name when no rule does', () => {
    assert.equal(nameOf(h('button', {}, '   '), 'button'), null);
  });
});

describe('labelsOf', () => {
  it('writes for, then wrapped, then aria-labelledby, one entry per distinct text', () => {
    const input = h('input', { id: 'f', 'aria-labelledby': 'h h2' });
    page(
      h('label', { for: 'f' }, 'Email'),
      h('label', { for: 'f' }, ' Email '),
      h('label', { for: 'f' }, 'Work address'),
      h('span', { id: 'h' }, 'Contact'),
      h('span', { id: 'h2' }, 'Email'),
      h('label', {}, 'Wrapped ', input),
    );
    assert.deepEqual(labelsOf(input), [
      { mechanism: 'for', value: 'Email' },
      { mechanism: 'for', value: 'Work address' },
      { mechanism: 'wrapped', value: 'Wrapped' },
      { mechanism: 'aria-labelledby', value: 'Contact' },
      { mechanism: 'aria-labelledby', value: 'Email' },
    ]);
  });

  it('a wrapping label that names the element in its for attribute is "for"', () => {
    const input = h('input', { id: 'f' });
    page(h('label', { for: 'f' }, 'Both ', input));
    assert.deepEqual(labelsOf(input), [{ mechanism: 'for', value: 'Both' }]);
  });

  it('holds nothing an entry control inside the label holds', () => {
    const input = h('input', { type: 'text', value: 'attr' });
    input.value = 'typed secret';
    const select = h('select', {}, h('option', {}, 'Chosen'));
    page(h('label', {}, 'Search ', input, select));
    assert.deepEqual(labelsOf(input), [{ mechanism: 'wrapped', value: 'Search' }]);
  });

  it('leaves out an empty text, one over 100 characters and a label in an editable region', () => {
    const input = h('input', { id: 'f', 'aria-labelledby': 'long' });
    page(
      h('label', { for: 'f' }, '  '),
      h('span', { id: 'long' }, 'x'.repeat(101)),
      h('div', { contenteditable: 'true' }, h('label', { for: 'f' }, 'typed')),
      input,
    );
    assert.deepEqual(labelsOf(input), []);
    const ok = h('input', { id: 'g' });
    page(h('label', { for: 'g' }, 'y'.repeat(100)), ok);
    assert.equal(labelsOf(ok).length, 1);
  });

  it('an element that takes no label has only aria-labelledby entries', () => {
    const div = h('div', { id: 'd', 'aria-labelledby': 't' });
    page(h('label', { for: 'd' }, 'no'), h('span', { id: 't' }, 'Title'), div);
    assert.deepEqual(labelsOf(div), [{ mechanism: 'aria-labelledby', value: 'Title' }]);
  });
});

describe('buildLocators: role_name', () => {
  it('writes role, source, name and its rule between tag_name and text, with the pair', () => {
    const first = h('button', {}, 'Save');
    const second = h('button', {}, 'Save');
    page(first, h('button', {}, 'Cancel'), h('div', { role: 'button' }, 'Save'), second);
    const all = buildLocators(second, '');
    const i = all.findIndex((l) => l.strategy === 'role_name');
    assert.deepEqual(all[i], {
      strategy: 'role_name',
      role: 'button',
      role_source: 'implicit',
      name: 'Save',
      name_from: 'content',
      match_count: 3,
      match_index: 2,
    });
    assert.equal(all[i - 1].strategy, 'tag_name');
    assert.equal(all[i + 1].strategy, 'text');
  });

  it('counts by role, not by tag', () => {
    const el = h('div', { role: 'button' }, 'Go');
    page(h('button', { role: 'link' }, 'Go'), h('input', { type: 'button', value: 'Go' }), el);
    assert.deepEqual(
      byStrategy(el, 'role_name').map((l) => [l.role_source, l.match_count, l.match_index]),
      [['explicit', 2, 1]],
    );
  });

  it('is omitted with no role, with no name and with a name over 100 characters', () => {
    const div = h('div', {}, 'Words');
    const empty = h('button', {});
    const long = h('button', {}, 'x'.repeat(101));
    const fits = h('button', {}, 'y'.repeat(100));
    page(div, empty, long, fits);
    assert.deepEqual(byStrategy(div, 'role_name'), []);
    assert.deepEqual(byStrategy(empty, 'role_name'), []);
    assert.deepEqual(byStrategy(long, 'role_name'), []);
    assert.equal(byStrategy(fits, 'role_name').length, 1);
  });

  it('writes the candidate without the pair past 100 elements of the role', () => {
    const buttons = Array.from({ length: 101 }, (_, n) => h('button', {}, `B${n}`));
    page(...buttons);
    const [entry] = byStrategy(buttons[5], 'role_name');
    assert.equal(entry.name, 'B5');
    assert.equal('match_count' in entry, false);
    const hundred = Array.from({ length: 100 }, (_, n) => h('button', {}, `B${n}`));
    page(...hundred, h('a', { href: '/' }, 'B5'));
    assert.equal(byStrategy(hundred[5], 'role_name')[0].match_count, 1);
  });

  it('writes the candidate without the pair where there is no document', () => {
    assert.deepEqual(byStrategy(h('button', {}, 'Save'), 'role_name'), [
      {
        strategy: 'role_name',
        role: 'button',
        role_source: 'implicit',
        name: 'Save',
        name_from: 'content',
      },
    ]);
  });

  it('a password input is a textbox named by its label, and has the label too', () => {
    const input = h('input', { id: 'p', type: 'password', placeholder: 'Password' });
    input.value = 'typed secret';
    page(h('label', { for: 'p' }, 'Password'), input);
    assert.deepEqual(byStrategy(input, 'role_name'), [
      {
        strategy: 'role_name',
        role: 'textbox',
        role_source: 'implicit',
        name: 'Password',
        name_from: 'label',
        match_count: 1,
        match_index: 0,
      },
    ]);
    assert.deepEqual(byStrategy(input, 'label'), [
      { strategy: 'label', mechanism: 'for', value: 'Password', match_count: 1, match_index: 0 },
    ]);
  });
});

describe('buildLocators: label', () => {
  it('counts the elements labelled the same way with the same text, in document order', () => {
    const a = h('input', { id: 'a' });
    const b = h('input', { id: 'b' });
    const c = h('input', { id: 'c' });
    page(
      h('label', { for: 'b' }, 'Amount'),
      a,
      b,
      h('label', { for: 'a' }, 'Amount'),
      h('label', { for: 'a' }, 'Amount'),
      h('label', {}, 'Amount', c),
    );
    assert.deepEqual(byStrategy(b, 'label'), [
      { strategy: 'label', mechanism: 'for', value: 'Amount', match_count: 2, match_index: 1 },
    ]);
    assert.deepEqual(byStrategy(c, 'label'), [
      { strategy: 'label', mechanism: 'wrapped', value: 'Amount', match_count: 1, match_index: 0 },
    ]);
  });

  it('counts aria-labelledby by any named element with the text', () => {
    const a = h('div', { 'aria-labelledby': 't1' });
    const b = h('div', { 'aria-labelledby': 'x t2' });
    page(
      h('span', { id: 't1' }, 'Total'),
      h('span', { id: 't2' }, 'Total'),
      h('span', { id: 'x' }, 'Other'),
      a,
      b,
    );
    assert.deepEqual(byStrategy(b, 'label'), [
      {
        strategy: 'label',
        mechanism: 'aria-labelledby',
        value: 'Other',
        match_count: 1,
        match_index: 0,
      },
      {
        strategy: 'label',
        mechanism: 'aria-labelledby',
        value: 'Total',
        match_count: 2,
        match_index: 1,
      },
    ]);
  });

  it('writes the entry without the pair past 100 labels, and past 100 aria-labelledby elements', () => {
    const input = h('input', { id: 'f' });
    const labels = Array.from({ length: 101 }, (_, n) =>
      h('label', { for: n ? `o${n}` : 'f' }, 'L'),
    );
    page(...labels, input);
    assert.deepEqual(byStrategy(input, 'label'), [
      { strategy: 'label', mechanism: 'for', value: 'L' },
    ]);

    const divs = Array.from({ length: 101 }, () => h('div', { 'aria-labelledby': 't' }));
    page(h('span', { id: 't' }, 'T'), ...divs);
    assert.deepEqual(byStrategy(divs[3], 'label'), [
      { strategy: 'label', mechanism: 'aria-labelledby', value: 'T' },
    ]);
  });
});

describe("the element's own text reaches no label and no aria-labelledby name", () => {
  it('an element that names itself gives nothing to that rule; the others it names still do', () => {
    const el = h('button', { id: 'b', 'aria-labelledby': 'b f' }, 'Delete');
    page(el, h('span', { id: 'f' }, 'file.txt'));
    assert.deepEqual(nameOf(el, 'button'), { name: 'file.txt', from: 'aria-labelledby' });
    assert.deepEqual(labelsOf(el), [{ mechanism: 'aria-labelledby', value: 'file.txt' }]);
  });

  it('a named element inside the element gives nothing: the content rule reads it', () => {
    const el = h('div', { role: 'button', 'aria-labelledby': 'k' }, h('span', { id: 'k' }, 'sk'));
    page(el);
    assert.deepEqual(nameOf(el, 'button'), { name: 'sk', from: 'content' });
    assert.deepEqual(labelsOf(el), []);
  });

  it('a label that holds the element gives its text less the element', () => {
    const el = h('button', {}, 'sk-live');
    page(h('label', {}, 'Key ', el, ' here'));
    assert.deepEqual(nameOf(el, 'button'), { name: 'Key here', from: 'label' });
    assert.deepEqual(labelsOf(el), [{ mechanism: 'wrapped', value: 'Key here' }]);
  });

  it('a label that holds only the element gives nothing', () => {
    const el = h('output', { id: 'o' }, '123-45-6789');
    page(h('label', {}, el));
    assert.deepEqual(labelsOf(el), []);
    assert.notEqual(nameOf(el, 'status')?.from, 'label');
  });

  it('a named element that holds the element gives its text less the element', () => {
    const el = h('button', { 'aria-labelledby': 'o' }, 'in');
    page(h('div', { id: 'o' }, 'pre ', h('span', {}, el)));
    assert.deepEqual(nameOf(el, 'button'), { name: 'pre', from: 'aria-labelledby' });
  });

  it('a label inside the element gives nothing', () => {
    const el = h('button', { id: 'b' }, h('label', { for: 'b' }, 'x'));
    page(el);
    assert.deepEqual(nameOf(el, 'button'), { name: 'x', from: 'content' });
    assert.deepEqual(labelsOf(el), []);
  });
});

describe('roleOf: a td under a table whose role attribute has more than one token', () => {
  it('follows the role the table has by the role rule', () => {
    const td = h('td', {}, 'c');
    page(h('table', { role: 'bogus grid' }, h('tr', {}, td)));
    assert.equal(roleOf(td).role, 'gridcell');
    const plain = h('td', {}, 'c');
    page(h('table', { role: 'presentation grid' }, h('tr', {}, plain)));
    assert.equal(roleOf(plain).role, 'cell');
  });
});

describe('buildLocators: order', () => {
  it('writes role_name and label in schema declaration order, ahead of placeholder', () => {
    const input = h('input', { id: 'f', placeholder: 'you@example.com' });
    page(h('label', { for: 'f' }, 'Email'), input);
    assert.deepEqual(
      buildLocators(input, '#f').map((l) => l.strategy),
      ['id', 'tag_name', 'role_name', 'label', 'placeholder', 'css'],
    );
  });
});
