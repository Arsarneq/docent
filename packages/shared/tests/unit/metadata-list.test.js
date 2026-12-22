/**
 * metadata-list.test.js — Unit tests for the metadata list both panels show
 * (views/metadata-list.js)
 *
 * The module runs over a small stand-in for the page: elements with children,
 * a class, a value and focus. What the browser itself does with focus, clicks
 * and `change` is held by the panel suites.
 */

import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { addMetadataRow, drawMetadataList, readMetadataList } from '../../views/metadata-list.js';

const { Event, EventTarget } = globalThis;

class FakeElement extends EventTarget {
  constructor(page, tag) {
    super();
    Object.assign(this, { ownerDocument: page, tag, children: [], className: '' });
  }
  append(...elements) {
    this.children.push(...elements);
  }
  replaceChildren(...elements) {
    this.children = elements;
  }
  contains(element) {
    return element === this || this.children.some((child) => child.contains(element));
  }
  querySelector(selector) {
    return this.children.find((child) => child.className.split(' ').includes(selector.slice(1)));
  }
}

let page;
let list;

beforeEach(() => {
  page = new EventTarget();
  page.createElement = (tag) => new FakeElement(page, tag);
  page.activeElement = null;
  list = page.createElement('div');
});

const inputs = (row) => [row.querySelector('.metadata-key'), row.querySelector('.metadata-value')];
const shown = () => list.children.map((row) => inputs(row).map((input) => input.value));

/** Focus an input and, given a text, type it. */
function type(row, column, text) {
  const input = inputs(list.children[row])[column];
  page.activeElement = input;
  if (text !== undefined) input.value = text;
}

/** Leave the list with a key or a pointer that is still down. */
function leave() {
  page.activeElement = null;
  list.dispatchEvent(Object.assign(new Event('focusout'), { relatedTarget: null }));
}

/** Let the key or the pointer up, and its click be handled. */
async function release(kind = 'pointerup') {
  page.dispatchEvent(new Event(kind));
  await settled();
}

/** What the module does after the event at hand has run. */
const settled = () => new Promise((resolve) => setTimeout(resolve));

/** Save as a panel does, resolving with the stored map. */
function save(stored) {
  const { metadata, taken } = readMetadataList(list, stored);
  taken();
  return metadata;
}

describe('the metadata list', () => {
  test('draws a row for each entry, with a named remove button', () => {
    drawMetadataList(list, 'p1', { env: 'staging', tag: ['a', 'b'] });
    assert.deepEqual(shown(), [
      ['env', 'staging'],
      ['tag', 'a, b'],
    ]);
    const remove = list.children[0].querySelector('.metadata-remove');
    assert.equal(remove.title, 'Remove');
    assert.equal(remove.ariaLabel, 'Remove');
  });

  test('is drawn from the newer map while the user is not in it', () => {
    drawMetadataList(list, 'p1', { env: 'staging' });
    drawMetadataList(list, 'p1', { env: 'production', team: 'a' });
    assert.deepEqual(shown(), [
      ['env', 'production'],
      ['team', 'a'],
    ]);
  });

  test('regression_1174_stays_as_it_is_while_the_user_types_in_it', async () => {
    drawMetadataList(list, 'p1', { env: 'staging' });
    addMetadataRow(list);
    const row = list.children[1];
    type(1, 0, 'own');
    drawMetadataList(list, 'p1', { 1: 'first', env: 'production' });
    assert.equal(list.children[1], row);
    assert.deepEqual(shown(), [
      ['env', 'staging'],
      ['own', ''],
    ]);

    // Saved over the newer map, and the list follows once the user has left.
    assert.deepEqual(save({ 1: 'first', env: 'production' }), {
      1: 'first',
      env: 'production',
      own: '',
    });
    assert.equal(list.children[1], row);
    leave();
    assert.equal(list.children[1], row);
    await release();
    assert.deepEqual(shown(), [
      ['1', 'first'],
      ['env', 'production'],
      ['own', ''],
    ]);
  });

  test('a focused row the user has not changed is not drawn again', async () => {
    drawMetadataList(list, 'p1', { env: 'staging' });
    type(0, 1);
    drawMetadataList(list, 'p1', { env: 'production' });
    assert.deepEqual(shown(), [['env', 'staging']]);
    leave();
    await release('keyup');
    assert.deepEqual(shown(), [['env', 'production']]);
  });

  test('moving between the inputs of the list does not leave it', async () => {
    drawMetadataList(list, 'p1', { env: 'staging' });
    type(0, 0);
    drawMetadataList(list, 'p1', { env: 'production' });
    const [, value] = inputs(list.children[0]);
    page.activeElement = value;
    list.dispatchEvent(Object.assign(new Event('focusout'), { relatedTarget: value }));
    await release('keyup');
    assert.deepEqual(shown(), [['env', 'staging']]);
  });

  test('a map that comes while the pointer is still down waits for it', async () => {
    drawMetadataList(list, 'p1', { env: 'staging' });
    type(0, 0);
    leave();
    drawMetadataList(list, 'p1', { env: 'production' });
    assert.deepEqual(shown(), [['env', 'staging']]);
    await release();
    assert.deepEqual(shown(), [['env', 'production']]);
  });

  test('a row without a key keeps the list as it is, since no save takes it', () => {
    drawMetadataList(list, 'p1', undefined);
    addMetadataRow(list);
    drawMetadataList(list, 'p1', { env: 'staging' });
    assert.deepEqual(shown(), [['', '']]);
  });

  test('a change a save has not taken yet keeps the list as it is', async () => {
    drawMetadataList(list, 'p1', { env: 'staging' });
    inputs(list.children[0])[1].value = 'test';
    drawMetadataList(list, 'p1', { env: 'staging', team: 'a' });
    assert.deepEqual(shown(), [['env', 'test']]);
    assert.deepEqual(save({ env: 'staging', team: 'a' }), { env: 'test', team: 'a' });
    assert.deepEqual(shown(), [['env', 'test']]);
    await settled();
    assert.deepEqual(shown(), [
      ['env', 'test'],
      ['team', 'a'],
    ]);
  });

  test('rows that share a key are saved as one list, also after a newer map came', () => {
    drawMetadataList(list, 'p1', undefined);
    for (const [row, value] of ['x', 'y'].entries()) {
      addMetadataRow(list);
      type(row, 0, 'k');
      type(row, 1, value);
    }
    assert.deepEqual(save(undefined), { k: ['x', 'y'] });
    type(0, 1, 'x2');
    drawMetadataList(list, 'p1', { k: ['x', 'y'], team: 'a' });
    assert.deepEqual(save({ k: ['x', 'y'], team: 'a' }), { k: ['x2', 'y'], team: 'a' });
  });

  test('another project or recording is drawn at once', async () => {
    drawMetadataList(list, 'p1', undefined);
    addMetadataRow(list);
    type(0, 1, 'half');
    const { taken } = readMetadataList(list, undefined);
    drawMetadataList(list, 'p2', { env: 'staging' });
    assert.deepEqual(shown(), [['env', 'staging']]);
    taken();
    await settled();
    assert.deepEqual(shown(), [['env', 'staging']]);
  });

  test('a save with nothing newer leaves the rows in their place', async () => {
    drawMetadataList(list, 'p1', { env: 'staging' });
    const [row] = list.children;
    inputs(row)[1].value = 'test';
    save({ env: 'staging' });
    await settled();
    assert.equal(list.children[0], row);
  });
});
