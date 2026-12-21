/**
 * service-worker-write-path.test.js — The worker's writes to the pending buffer.
 *
 * Every captured action reaches the pending buffer through one serialized
 * write queue in the worker (extension runtime, the pending buffer's single
 * writer), and a step commit takes the buffer's actions into the step. This
 * suite imports the shipped worker behind a fake `chrome` global (the
 * approach `service-worker-navigation.test.js` documents) whose storage
 * writes a case can make fail or hold back, and drives it through the
 * messages a recorder and a panel send.
 *
 * Uses Node.js built-in test runner.
 */

import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const RUNTIME_ID = 'test-extension';
const TAB = 7;
const TOP = 0;

const storage = { projects: [], recording: false, pendingActions: [], pendingCount: 0 };
const listeners = {};
const noListener = { addListener() {} };
const storageWatchers = [];

// What the next write of a non-empty pending buffer does: null writes it,
// an Error is thrown in its place, a promise holds the write until it settles.
let nextAppendWrite = null;
// What the storage reports as in use.
let bytesInUse = 0;
// Called as a write is held back.
let onHeld = () => {};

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
    session: (() => {
      // An in-memory session store: the worker keeps the record of the tabs
      // introduced there (extension capture principles ECP-19).
      const kept = {};
      return {
        get: async (keys) =>
          structuredClone(
            Object.fromEntries(
              (keys == null ? Object.keys(kept) : [].concat(keys))
                .filter((key) => key in kept)
                .map((key) => [key, kept[key]]),
            ),
          ),
        set: async (items) => Object.assign(kept, structuredClone(items)),
        remove: async (keys) => [].concat(keys).forEach((key) => delete kept[key]),
      };
    })(),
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

const from = (frameId) => ({ id: RUNTIME_ID, frameId, tab: { id: TAB } });
/** Send a message from a frame of the tab and give back the worker's answer. */
const fromFrame = (message) =>
  new Promise((resolve) => listeners.message(message, from(TOP), resolve));
// A panel's requests come from the extension's own page (runtime ERT-7).
const PANEL = { id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}/sidepanel/index.html` };
/** Send a message from the panel and give back the worker's answer. */
const fromPanel = (message) => new Promise((resolve) => listeners.message(message, PANEL, resolve));
const append = (name) =>
  fromFrame({ type: 'APPEND_ACTION', action: { type: 'click', name, timestamp: Date.now() } });
const names = (actions) => actions.map((a) => a.name);

let active;

describe('SERVICE WORKER: the write path of the pending buffer', () => {
  before(async () => {
    await import('../../background/service-worker.js');
    const { project } = await fromPanel({ type: 'PROJECT_CREATE', name: 'P' });
    const { recording } = await fromPanel({
      type: 'RECORDING_CREATE',
      project_id: project.project_id,
      name: 'R',
    });
    active = { project_id: project.project_id, recording_id: recording.recording_id };
  });

  beforeEach(async () => {
    nextAppendWrite = null;
    bytesInUse = 0;
    // Capture on, an empty buffer, and the frame registered as its recorder does.
    await fromPanel({ type: 'STORAGE_RESUME' });
    await fromPanel({ type: 'RECORDING_CLEAR', ...active });
    await fromPanel({ type: 'RECORDING_START', ...active });
    listeners.message({ type: 'FRAME_READY' }, from(TOP), () => {});
  });

  it('regression_noissue_an_append_over_a_full_quota_and_the_appends_while_paused_are_answered_as_failed', async () => {
    nextAppendWrite = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    const full = await append('over the quota');
    const paused = await append('while paused');

    assert.equal(full.ok, false, 'the append the full quota refused');
    assert.equal(paused.ok, false, 'the append dropped while capture is paused');
    assert.deepEqual(storage.pendingActions, []);
  });

  it('regression_1044_a full quota keeps capture stopped while nothing was freed, even after Keep recording', async () => {
    bytesInUse = 9 * 1024 * 1024;
    await fromPanel({ type: 'STORAGE_RESUME' });
    nextAppendWrite = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    const full = await append('over the quota');
    assert.equal(full.ok, false, 'the append the full quota refused');
    // A later write re-reads the usage; 9 MiB is still in use.
    await fromPanel({ type: 'RECORDING_CLEAR', ...active });
    await fromPanel({ type: 'STORAGE_RESUME' });
    assert.equal(storage.docentStorageQuota.override, false, 'a full quota ends the choice');
    const after = await append('after the storage was reported full');
    assert.equal(after.ok, false, 'capture stays stopped while nothing was freed');
  });

  it('regression_noissue_an_append_in_flight_at_a_commit_is_in_the_step', async () => {
    await append('first');
    let release;
    nextAppendWrite = new Promise((resolve) => (release = resolve));
    const held = new Promise((resolve) => (onHeld = resolve));
    const inFlight = append('in flight');
    // The append has read the buffer and its write is held back.
    await held;

    const commit = fromPanel({ type: 'STEP_COMMIT', ...active, narration: 'one' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const [committed] = await Promise.all([commit, inFlight]);

    assert.equal(committed.ok, true);
    assert.deepEqual(names(committed.step.actions), ['first', 'in flight']);
    assert.deepEqual(storage.pendingActions, []);
  });

  it('regression_noissue_a_failed_append_leaves_the_appends_after_it_stored', async () => {
    nextAppendWrite = new Error('IO error: the write did not complete');
    const failed = await append('lost');
    const after = await append('next');

    assert.equal(failed.ok, false, 'the failed append is answered as failed');
    assert.deepEqual(after, { ok: true });
    assert.deepEqual(names(storage.pendingActions), ['next']);
  });

  it('the one-way capture-path messages get no response', async () => {
    for (const message of [
      { type: 'FRAME_READY' },
      { type: 'POINTER_PRESSED' },
      { type: 'HELD_KEY', event: 'down', code: 'Escape', key: 'Escape' },
      { type: 'HELD_KEY', event: 'up', code: 'Escape', key: 'Escape' },
    ]) {
      let responses = 0;
      const keepsPortOpen = listeners.message(message, from(TOP), () => {
        responses += 1;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.ok(!keepsPortOpen, `${message.type} leaves the port closed`);
      assert.equal(responses, 0, `${message.type} is not answered`);
    }
  });
});
