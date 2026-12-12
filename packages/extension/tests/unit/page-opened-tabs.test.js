/**
 * page-opened-tabs.test.js — The page-opened tab set (extension capture
 * principles ECP-8), held in a storage area so a worker suspension keeps it
 * (extension runtime ERT-1).
 *
 * A second set made over the same area stands in for the worker started again
 * after a suspension: nothing of the first set's memory reaches it.
 *
 * Uses the Node.js built-in test runner.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPageOpenedTabs } from '../../lib/page-opened-tabs.js';

/** A storage area over a plain object, with the get/set/remove forms the set uses. */
function fakeArea(initial = {}) {
  const store = { ...initial };
  return {
    store,
    async get(keys) {
      const list = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (k in store) out[k] = store[k];
      return out;
    },
    async set(items) {
      Object.assign(store, items);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    },
  };
}

describe('page-opened tab set', () => {
  it('takes a tab it was given, once', async () => {
    const tabs = createPageOpenedTabs(fakeArea());
    await tabs.add(7);
    assert.equal(await tabs.take(7), true);
    assert.equal(await tabs.take(7), false);
  });

  it('takes no tab it was not given', async () => {
    const tabs = createPageOpenedTabs(fakeArea());
    await tabs.add(7);
    assert.equal(await tabs.take(8), false);
    assert.deepEqual(await tabs.ids(), [7]);
  });

  it('keeps its tabs for a set made again over the same area (a worker suspension)', async () => {
    const area = fakeArea();
    await createPageOpenedTabs(area).add(7);
    const afterSuspension = createPageOpenedTabs(area);
    assert.deepEqual(await afterSuspension.ids(), [7]);
    assert.equal(await afterSuspension.take(7), true);
    assert.deepEqual(await afterSuspension.ids(), []);
  });

  it('holds one key per tab, named pageOpenedTab:<tab id>, beside keys of others', async () => {
    const area = fakeArea({ docentSecretKey: 'k' });
    const tabs = createPageOpenedTabs(area);
    await tabs.add(3);
    await tabs.add(41);
    assert.deepEqual(area.store, {
      docentSecretKey: 'k',
      'pageOpenedTab:3': true,
      'pageOpenedTab:41': true,
    });
    assert.deepEqual(
      (await tabs.ids()).sort((a, b) => a - b),
      [3, 41],
    );
  });
});
