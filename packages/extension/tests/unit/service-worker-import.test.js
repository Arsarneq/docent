/**
 * service-worker-import.test.js — The worker's import of a `.docent.json` file.
 *
 * The panel hands the worker a file that passed the import check; the worker
 * stores the project the shared import builder makes of it
 * (`shared/lib/import-project.js`), as the desktop panel does, so one file
 * yields the same stored project on both platforms. This suite imports the
 * shipped worker behind a fake `chrome` global (the approach
 * `service-worker-stored-null-project.test.js` takes) and imports one file twice.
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

const FILE = {
  project: {
    project_id: '01900000-0000-7000-8000-0000000000f1',
    name: 'Imported',
    created_at: '2026-01-02T03:04:05.000Z',
  },
  recordings: [
    {
      recording_id: '01900000-0000-7000-8000-0000000000f2',
      name: 'Flow',
      created_at: '2026-01-02T03:04:05.000Z',
      steps: [
        {
          logical_id: '01900000-0000-7000-8000-0000000000f3',
          step_number: 1,
          created_at: '2026-01-02T03:04:05.000Z',
          narration: 'Open the page',
          narration_source: 'typed',
          not_a_step_field: 'dropped',
        },
      ],
    },
  ],
};

describe('SERVICE WORKER: importing a file', () => {
  const workerStorage = {
    projects: [],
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

  let first;
  let copy;
  let refused;

  before(async () => {
    globalThis.chrome = fakeChrome(
      workerStorage,
      async (value) => value,
      (fn) => (workerOnMessage = fn),
    );
    await import('../../background/service-worker.js');
    first = await send({ type: 'PROJECT_IMPORT', exportData: structuredClone(FILE) });
    copy = await send({ type: 'PROJECT_IMPORT', exportData: structuredClone(FILE) });
    refused = await send({ type: 'PROJECT_IMPORT', exportData: { project: FILE.project } });
  });

  it('regression_noissue_stores_each_step_through_the_shared_step_allowlist', () => {
    const [step] = first.project.recordings[0].steps;
    assert.match(step.uuid, /^[0-9a-f-]{36}$/, 'a step the file gives no uuid gets one');
    assert.deepEqual(step.actions, []);
    assert.equal(step.deleted, false);
    assert.equal(
      'not_a_step_field' in step,
      false,
      'a key the step schema does not name is dropped',
    );
  });

  it("regression_noissue_a_copy_keeps_the_file's_created_at_and_gets_new_recording_ids", () => {
    assert.equal(copy.ok, true);
    assert.notEqual(copy.project.project_id, FILE.project.project_id);
    assert.equal(copy.project.name, 'Imported (copy)');
    assert.equal(copy.project.created_at, FILE.project.created_at);
    assert.notEqual(copy.project.recordings[0].recording_id, FILE.recordings[0].recording_id);
  });

  it('refuses a file with no recordings list, storing nothing', () => {
    assert.deepEqual(refused, { ok: false, error: 'Invalid export file' });
    assert.equal(workerStorage.projects.length, 2);
  });
});
