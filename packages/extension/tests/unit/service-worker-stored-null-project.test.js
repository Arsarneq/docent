/**
 * service-worker-stored-null-project.test.js — A stored projects list holding
 * null where a project was removed.
 *
 * An earlier version, accepting the server's deletion of a project, stored
 * null in the project's place. The worker reads its projects from storage when
 * it starts; this suite imports the shipped worker behind a fake `chrome`
 * global over such a list (the approach `service-worker-wake.test.js` takes)
 * and holds that the worker reads the projects alone.
 *
 * Uses Node.js built-in test runner.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { createProject } from '../../shared/lib/session.js';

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

// Regression: #948 — with null stored in a removed project's place, the
// projects list, a project's deletion and every sync stopped on it.
describe('SERVICE WORKER: a stored list holding null where a project was', () => {
  const first = createProject('First');
  const second = createProject('Second');
  const workerStorage = {
    projects: [first, null, second],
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

  let listed;
  let deleted;

  before(async () => {
    globalThis.chrome = fakeChrome(
      workerStorage,
      async (value) => value,
      (fn) => (workerOnMessage = fn),
    );
    await import('../../background/service-worker.js');
    listed = await send({ type: 'PROJECTS_LIST' });
    deleted = await send({ type: 'PROJECT_DELETE', project_id: first.project_id });
  });

  it('regression_948_lists_the_stored_projects_alone', () => {
    assert.equal(listed.ok, true);
    assert.deepEqual(
      listed.projects.map((p) => p.project_id),
      [first.project_id, second.project_id],
    );
  });

  it('regression_948_deletes_a_project_from_such_a_list', () => {
    assert.equal(deleted.ok, true);
    assert.deepEqual(
      workerStorage.projects.map((p) => p?.project_id ?? null),
      [second.project_id],
    );
  });
});
