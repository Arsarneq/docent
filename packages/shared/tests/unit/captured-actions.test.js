/**
 * captured-actions.test.js — Unit tests for what both panels show of the
 * captured actions in no step (views/captured-actions.js)
 *
 * The module runs over a small stand-in for the page's elements. What a
 * browser draws is held by the panel suites.
 */

import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  capturedCountText,
  drawCapturedActions,
  earlierActionsText,
  showCapturedCounts,
} from '../../views/captured-actions.js';

const element = () => {
  const classes = new Set();
  return {
    textContent: '',
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    get hidden() {
      return classes.has('hidden');
    },
  };
};

/** A list whose rows are objects, so a row kept can be told from one drawn again. */
function fakeList() {
  const children = [];
  return {
    children,
    get lastElementChild() {
      return { remove: () => children.pop() };
    },
    insertAdjacentHTML(where, html) {
      assert.equal(where, 'beforeend');
      for (const row of html.split('<li').slice(1)) children.push({ html: row });
    },
  };
}

const click = (text) => ({ type: 'click', element: { text } });
let on;
const texts = () => on.list.children.map((row) => row.html.match(/one|two|late|other/)[0]);

beforeEach(() => {
  on = { section: element(), list: fakeList(), count: element(), note: element() };
});

describe('the live list of captured actions', () => {
  test('an action captured last is one row added, the others stay as they are', () => {
    drawCapturedActions(on, [click('one')], 0);
    const [first] = on.list.children;
    drawCapturedActions(on, [click('one'), click('two')], 0);
    assert.deepEqual(texts(), ['one', 'two']);
    assert.equal(on.list.children[0], first);
    assert.equal(on.count.textContent, '2');
    assert.equal(on.section.hidden, false);
  });

  test('an action that arrives behind a later one is drawn in its place', () => {
    drawCapturedActions(on, [click('one'), click('two')], 0);
    drawCapturedActions(on, [click('one'), click('late'), click('two')], 0);
    assert.deepEqual(texts(), ['one', 'late', 'two']);
  });

  test("another recording's actions replace the ones shown, also when they are as many", () => {
    drawCapturedActions(on, [click('one')], 0);
    drawCapturedActions(on, [click('other')], 0);
    assert.deepEqual(texts(), ['other']);
  });

  test('with none the section and the note are hidden', () => {
    drawCapturedActions(on, [click('one')], 1);
    assert.equal(on.note.hidden, false);
    drawCapturedActions(on, [], 0);
    assert.deepEqual(on.list.children, []);
    assert.equal(on.count.textContent, '0');
    assert.equal(on.section.hidden, true);
    assert.equal(on.note.hidden, true);
  });

  test('the note names how many were captured earlier', () => {
    drawCapturedActions(on, [click('one'), click('two')], 2);
    assert.equal(on.note.textContent, earlierActionsText(2));
    assert.match(earlierActionsText(1), /^1 action captured earlier is in no step yet\./);
    assert.match(earlierActionsText(2), /^2 actions captured earlier are in no step yet\./);
  });
});

describe('the captured actions named on a recording row', () => {
  test('each row names its own number, and none where it has none', () => {
    const row = (recordingId) => {
      const captured = element();
      return { dataset: { recordingId }, captured, querySelector: () => captured };
    };
    const rows = [row('a'), row('b'), row('c')];
    rows[2].captured.textContent = 'from before';
    const list = { querySelectorAll: () => rows };
    showCapturedCounts(
      list,
      new Map([
        ['a', 1],
        ['b', 3],
      ]),
    );
    assert.deepEqual(
      rows.map((r) => r.captured.textContent),
      [' · 1 captured action in no step', ' · 3 captured actions in no step', ''],
    );
    assert.equal(capturedCountText(0), '');
  });
});
