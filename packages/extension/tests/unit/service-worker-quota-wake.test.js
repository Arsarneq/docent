/**
 * service-worker-quota-wake.test.js — A worker that wakes with the storage full.
 *
 * The worker's pressure state lives in memory and is rebuilt on every wake from
 * the key it published (extension capture principles ECP-11). This suite imports
 * the shipped worker behind a fake `chrome` global whose storage already holds an
 * `exceeded` quota key at 9 MiB in use, and checks that the wake leaves capture
 * stopped, with Keep recording refused, while nothing has been freed.
 *
 * Uses Node.js built-in test runner.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

const RUNTIME_ID = 'test-extension';

// A worker that wakes with the storage already reported full at 9 MiB in use.
const FULL = 9 * 1024 * 1024;
const storage = {
  projects: [],
  recording: false,
  pendingActions: [],
  pendingCount: 0,
  docentStorageQuota: { band: 'exceeded', paused: true, override: false, bytesInUse: FULL },
};
const listeners = {};
const noListener = { addListener() {} };
const storageWatchers = [];

// What the next write of a non-empty pending buffer does: null writes it,
// an Error is thrown in its place, a promise holds the write until it settles.
let nextAppendWrite = null;
// What the storage reports as in use.
const bytesInUse = FULL;
// Called as a write is held back.
const onHeld = () => {};

globalThis.chrome = {
  runtime: {
    id: RUNTIME_ID,
    onInstalled: noListener,
    onConnect: { addListener: () => {} },
    onMessage: { addListener: (fn) => (listeners.message = fn) },
    getURL: (p) => p,
    sendMessage: async () => ({}),
  },
  action: { onClicked: noListener },
  storage: {
    local: {
      get: async (keys) => {
        const list = keys == null ? Object.keys(storage) : [].concat(keys);
        return structuredClone(
          Object.fromEntries(list.filter((k) => k in storage).map((k) => [k, storage[k]])),
        );
      },
      set: async (items) => {
        if (items.pendingActions?.length > 0 && nextAppendWrite) {
          const what = nextAppendWrite;
          nextAppendWrite = null;
          if (what instanceof Error) throw what;
          onHeld();
          await what;
        }
        const was = storage.recording;
        Object.assign(storage, structuredClone(items));
        if ('recording' in items && items.recording !== was) {
          const change = { recording: { oldValue: was, newValue: items.recording } };
          for (const watch of storageWatchers) watch(change, 'local');
        }
      },
      getBytesInUse: async () => bytesInUse,
      remove: async (keys) => [].concat(keys).forEach((k) => delete storage[k]),
    },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener: (fn) => storageWatchers.push(fn) },
  },
  webNavigation: {
    onCompleted: noListener,
    onCommitted: noListener,
    onBeforeNavigate: noListener,
    getAllFrames: async () => [],
  },
  tabs: {
    onActivated: noListener,
    onCreated: noListener,
    onRemoved: noListener,
    query: async () => [],
    get: async () => ({}),
    // END_TYPING and HELD_KEY_REPORTS: the frame has nothing left to write.
    sendMessage: async () => ({ ok: true }),
  },
  windows: { onFocusChanged: noListener, WINDOW_ID_NONE: -1 },
  scripting: { executeScript: async () => {} },
  alarms: { create() {}, clear() {}, onAlarm: noListener },
  sidePanel: { open: async () => {} },
};

/** Send a message from the panel and give back the worker's answer. */
const fromPanel = (message) =>
  new Promise((resolve) => listeners.message(message, { id: RUNTIME_ID }, resolve));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('SERVICE WORKER: waking with the storage full', () => {
  before(async () => {
    await import('../../background/service-worker.js');
    await settle();
  });

  it('regression_1044_a wake keeps the full band while usage has not dropped', () => {
    assert.equal(storage.docentStorageQuota.band, 'exceeded');
    assert.equal(storage.docentStorageQuota.paused, true);
  });

  it('regression_1044_Keep recording after the wake leaves capture stopped', async () => {
    await fromPanel({ type: 'STORAGE_RESUME' });
    assert.equal(storage.docentStorageQuota.band, 'exceeded');
    assert.equal(storage.docentStorageQuota.paused, true);
    assert.equal(storage.docentStorageQuota.override, false);
  });
});
