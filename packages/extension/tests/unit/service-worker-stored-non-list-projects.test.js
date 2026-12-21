/**
 * service-worker-stored-non-list-projects.test.js: a stored `projects` value
 * that is not a list.
 *
 * The worker reads its projects from storage when it starts. It leaves out
 * null entries of a stored list; a stored value that is no list it takes as it
 * is, as before, so no save writes an empty list over it. This suite imports
 * the shipped worker behind a fake `chrome` global over such a value (the
 * approach `service-worker-wake.test.js` takes).
 *
 * Uses Node.js built-in test runner.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

/**
 * A fake `chrome` over `storage`, whose reads are answered by `read` (given
 * what storage held when asked). `onMessage` receives the worker's listener.
 */
function fakeChrome(storage, read, onMessage) {
  const noListener = { addListener() {} };
  const getFrom = (keys) => {
    const list = keys == null ? Object.keys(storage) : [].concat(keys);
    return structuredClone(
      Object.fromEntries(list.filter((k) => k in storage).map((k) => [k, storage[k]])),
    );
  };
  return {
    runtime: {
      id: 'test-extension',
      onInstalled: noListener,
      onConnect: { addListener: () => {} },
      onMessage: { addListener: onMessage },
      getURL: (p) => p,
      sendMessage: async () => ({}),
    },
    action: { onClicked: noListener },
    storage: {
      local: {
        get: (keys) => read(getFrom(keys)),
        set: async (items) => void Object.assign(storage, structuredClone(items)),
        getBytesInUse: async () => 0,
        remove: async (keys) => [].concat(keys).forEach((k) => delete storage[k]),
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: noListener,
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
    },
    scripting: { executeScript: async () => {} },
    windows: { onFocusChanged: noListener },
    alarms: { create() {}, clear() {}, onAlarm: noListener },
    sidePanel: { open: async () => {} },
  };
}

describe('SERVICE WORKER: a stored projects value that is no list', () => {
  const stored = { kept: 'as it was' };
  const workerStorage = {
    projects: structuredClone(stored),
    activeProjectId: null,
    activeRecordingId: null,
    pendingActions: [],
    pendingCount: 0,
  };
  let workerOnMessage = null;
  // A panel's requests come from the extension's own page (runtime ERT-7).
  const PANEL = {
    id: 'test-extension',
    url: 'chrome-extension://test-extension/sidepanel/index.html',
  };
  const send = (message) => new Promise((resolve) => workerOnMessage(message, PANEL, resolve));

  before(async () => {
    globalThis.chrome = fakeChrome(
      workerStorage,
      async (value) => value,
      (fn) => (workerOnMessage = fn),
    );
    await import('../../background/service-worker.js');
    await send({ type: 'PROJECT_CREATE', name: 'Made after the start' });
  });

  it('is not replaced by an empty list that a save then writes over it', () => {
    assert.deepEqual(workerStorage.projects, stored);
  });
});
