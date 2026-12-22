/**
 * service-worker-waiting-actions.test.js — Captured actions belong to their
 * recording.
 *
 * A recording's captured actions stay with it until the person commits or
 * clears them (extension guide, Pending actions): opening or creating another
 * recording or project sets them aside under the recording's id, and never
 * discards them or gives them to another recording. This suite imports the
 * shipped worker behind a fake `chrome` global (the approach
 * `service-worker-navigation.test.js` documents) and starts it on storage as
 * an earlier version left it: one list, and no active recording.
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
// The key whose next write to storage fails, or null.
let failWriteOf = null;
// Called ahead of a write that holds `waitingActions`, and waited for.
let beforeMove = null;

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
        if ('waitingActions' in items && beforeMove) {
          const wait = beforeMove;
          beforeMove = null;
          await wait();
        }
        if (failWriteOf !== null && failWriteOf in items) {
          failWriteOf = null;
          throw new Error('IO error: the write did not complete');
        }
        const was = storage.recording;
        Object.assign(storage, structuredClone(items));
        if ('recording' in items && items.recording !== was) {
          const change = { recording: { oldValue: was, newValue: items.recording } };
          for (const watch of storageWatchers) watch(change, 'local');
        }
      },
      getBytesInUse: async () => 0,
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
    onActivated: { addListener: (fn) => (listeners.activated = fn) },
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

const waiting = () =>
  Object.fromEntries(
    Object.entries(storage.waitingActions ?? {}).map(([id, actions]) => [id, names(actions)]),
  );

let project;
const recordings = {};
const ids = (name) => ({
  project_id: project.project_id,
  recording_id: recordings[name].recording_id,
});
const open = (name) => fromPanel({ type: 'RECORDING_OPEN', ...ids(name) });
/** Capture `actions` into the recording `name`, which is open. */
async function captureInto(name, ...actions) {
  await fromPanel({ type: 'RECORDING_START', ...ids(name) });
  listeners.message({ type: 'FRAME_READY' }, from(TOP), () => {});
  for (const action of actions) assert.equal((await append(action)).ok, true, action);
}

describe('SERVICE WORKER: captured actions belong to their recording', () => {
  before(async () => {
    const { createProject, createRecording } = await import('../../shared/lib/session.js');
    const legacy = createProject('Legacy');
    recordings.legacy = createRecording(legacy, 'Legacy');
    storage.projects = [legacy];
    storage.pendingActions = [{ type: 'click', name: 'from the earlier version', timestamp: 1 }];
    storage.pendingCount = 1;
    storage.activeProjectId = legacy.project_id;
    storage.activeRecordingId = null;
    await import('../../background/service-worker.js');
    project = legacy;
  });

  it('a list an earlier version stored with no recording goes to the first recording opened, not to one created', async () => {
    const created = await fromPanel({
      type: 'RECORDING_CREATE',
      project_id: project.project_id,
      name: 'Created',
    });
    recordings.created = created.recording;
    assert.deepEqual(storage.pendingActions, []);
    await open('legacy');
    assert.deepEqual(waiting(), { [ids('legacy').recording_id]: ['from the earlier version'] });
    const { step } = await fromPanel({ type: 'STEP_COMMIT', ...ids('legacy'), narration: 'old' });
    assert.deepEqual(names(step.actions), ['from the earlier version']);
    assert.deepEqual(waiting(), {});
  });

  describe('with two recordings', () => {
    beforeEach(async () => {
      failWriteOf = null;
      for (const earlier of storage.projects.filter((p) => p.name !== 'Legacy')) {
        await fromPanel({ type: 'PROJECT_DELETE', project_id: earlier.project_id });
      }
      project = (await fromPanel({ type: 'PROJECT_CREATE', name: 'P' })).project;
      for (const name of ['A', 'B']) {
        const { recording } = await fromPanel({
          type: 'RECORDING_CREATE',
          project_id: project.project_id,
          name,
        });
        recordings[name] = recording;
      }
      await open('A');
    });

    it('opening another recording sets them aside, and a commit back in their own takes them first', async () => {
      await captureInto('A', 'a1');
      await open('B');
      assert.equal(storage.recording, false);
      assert.equal(storage.pendingCount, 0);
      assert.deepEqual(waiting(), { [ids('A').recording_id]: ['a1'] });
      const none = await fromPanel({ type: 'STEP_COMMIT', ...ids('B'), narration: 'b' });
      assert.equal(none.ok, false, "another recording's actions are not this step's");
      await captureInto('B', 'b1');
      await open('A');
      await captureInto('A', 'a2');
      const { step } = await fromPanel({ type: 'STEP_COMMIT', ...ids('A'), narration: 'a' });
      assert.deepEqual(names(step.actions), ['a1', 'a2']);
      assert.deepEqual(waiting(), { [ids('B').recording_id]: ['b1'] });
    });

    it('opening the recording capture goes to, or its project, leaves capture running', async () => {
      await captureInto('A', 'a1');
      await fromPanel({ type: 'PROJECT_OPEN', project_id: project.project_id });
      assert.equal((await open('A')).ok, true);
      assert.equal(storage.recording, true);
      assert.equal((await append('a2')).ok, true);
      assert.deepEqual(names(storage.pendingActions), ['a1', 'a2']);
    });

    for (const [what, act] of [
      ['opening another project', () => fromPanel({ type: 'PROJECT_OPEN', project_id: other() })],
      ['creating a project', () => fromPanel({ type: 'PROJECT_CREATE', name: 'New' })],
      [
        'creating a recording',
        () => fromPanel({ type: 'RECORDING_CREATE', project_id: project.project_id, name: 'New' }),
      ],
    ]) {
      it(`${what} sets them aside`, async () => {
        await captureInto('A', 'a1');
        assert.equal((await act()).ok, true);
        assert.deepEqual(waiting(), { [ids('A').recording_id]: ['a1'] });
        assert.deepEqual(storage.pendingActions, []);
      });
    }
    const other = () => storage.projects.find((p) => p.name === 'Legacy').project_id;

    it('Clear removes what waited and what was captured since', async () => {
      await captureInto('A', 'a1');
      await open('B');
      await open('A');
      await captureInto('A', 'a2');
      await fromPanel({ type: 'RECORDING_CLEAR', ...ids('A') });
      assert.deepEqual(waiting(), {});
      assert.deepEqual(storage.pendingActions, []);
    });

    it("a re-record's commit and its cancel take only what it captured", async () => {
      await captureInto('A', 'a1');
      const { step } = await fromPanel({ type: 'STEP_COMMIT', ...ids('A'), narration: 'a' });
      await captureInto('A', 'waits');
      assert.equal((await fromPanel({ type: 'RECORDING_SET_ASIDE', ...ids('A') })).ok, true);
      await captureInto('A', 'cancelled');
      await fromPanel({ type: 'RECORDING_CLEAR', ...ids('A'), rerecord: true });
      assert.deepEqual(waiting(), { [ids('A').recording_id]: ['waits'] });
      await captureInto('A', 'take');
      const again = await fromPanel({
        type: 'STEP_COMMIT',
        ...ids('A'),
        narration: 'a',
        logical_id: step.logical_id,
      });
      assert.deepEqual(names(again.step.actions), ['take']);
      assert.deepEqual(waiting(), { [ids('A').recording_id]: ['waits'] });
    });

    it('setting aside is refused for a recording that is not the active one', async () => {
      const refused = await fromPanel({ type: 'RECORDING_SET_ASIDE', ...ids('B') });
      assert.equal(refused.ok, false);
    });

    it('deleting a recording or a project takes its waiting actions with it', async () => {
      await captureInto('A', 'a1');
      await open('B');
      await captureInto('B', 'b1');
      await fromPanel({ type: 'RECORDING_DELETE', ...ids('A') });
      assert.deepEqual(waiting(), {});
      await fromPanel({ type: 'PROJECT_DELETE', project_id: project.project_id });
      assert.deepEqual(waiting(), {});
      assert.deepEqual(storage.pendingActions, [], 'no later recording is given them');
    });

    it('a write that fails while they are set aside loses none of them', async () => {
      await captureInto('A', 'a1');
      failWriteOf = 'waitingActions';
      assert.equal((await open('B')).ok, false);
      assert.deepEqual(names(storage.pendingActions), ['a1']);
      assert.equal(storage.activeRecordingId, ids('A').recording_id);
      const { step } = await fromPanel({ type: 'STEP_COMMIT', ...ids('A'), narration: 'a' });
      assert.deepEqual(names(step.actions), ['a1'], 'they are still in their own recording');
    });

    it('a commit whose write fails leaves the actions and no step, and the next one takes them once', async () => {
      await captureInto('A', 'a1');
      await open('B');
      await open('A');
      await captureInto('A', 'a2');
      failWriteOf = 'projects';
      const failed = await fromPanel({ type: 'STEP_COMMIT', ...ids('A'), narration: 'a' });
      assert.equal(failed.ok, false);
      assert.deepEqual(waiting(), { [ids('A').recording_id]: ['a1'] });
      assert.deepEqual(names(storage.pendingActions), ['a2']);
      await fromPanel({ type: 'STEP_COMMIT', ...ids('A'), narration: 'a' });
      const stored = storage.projects.find((p) => p.project_id === project.project_id);
      const { steps } = stored.recordings.find((r) => r.name === 'A');
      assert.deepEqual(
        steps.map((step) => names(step.actions)),
        [['a1', 'a2']],
      );
    });

    it('a recording left with actions twice has all of them', async () => {
      await captureInto('A', 'a1');
      await open('B');
      await open('A');
      await captureInto('A', 'a2');
      await open('B');
      assert.deepEqual(waiting(), { [ids('A').recording_id]: ['a1', 'a2'] });
    });

    it('deleting the active recording takes the actions just captured with it', async () => {
      await captureInto('A', 'a1');
      await fromPanel({ type: 'RECORDING_DELETE', ...ids('A') });
      await open('B');
      assert.deepEqual(waiting(), {});
      assert.deepEqual(storage.pendingActions, []);
    });

    for (const [type, more] of [
      ['STEP_COMMIT', { narration: 'a' }],
      ['RECORDING_CLEAR', {}],
      ['RECORDING_SET_ASIDE', {}],
    ]) {
      it(`a ${type} for the recording left, sent while another is being opened, touches neither's`, async () => {
        await open('B');
        await captureInto('B', 'b1');
        await open('A');
        await captureInto('A', 'a1');
        let raced;
        beforeMove = async () => {
          raced = fromPanel({ type, ...ids('A'), ...more });
          await new Promise((resolve) => setTimeout(resolve, 5));
        };
        assert.equal((await open('B')).ok, true);
        assert.deepEqual(await raced, { ok: false, error: 'Not the active recording' });
        assert.deepEqual(waiting(), {
          [ids('A').recording_id]: ['a1'],
          [ids('B').recording_id]: ['b1'],
        });
      });
    }

    it('an action whose tab is still being read when capture moves on stays in its recording', async () => {
      await captureInto('A', 'a1');
      let tabRead;
      const read = new Promise((resolve) => (tabRead = resolve));
      const { get } = globalThis.chrome.tabs;
      globalThis.chrome.tabs.get = async (id) => {
        await read;
        return { id, url: 'https://late.example/', title: 'Late', active: true };
      };
      try {
        const switched = listeners.activated({ tabId: 99, windowId: 1 });
        await new Promise((resolve) => setTimeout(resolve, 5));
        await open('B');
        tabRead();
        await switched;
      } finally {
        globalThis.chrome.tabs.get = get;
      }
      assert.deepEqual(storage.pendingActions, []);
      const held = storage.waitingActions[ids('A').recording_id];
      assert.deepEqual(
        held.map((a) => a.type),
        ['click', 'context_switch'],
      );
    });

    it('typing not yet written when another recording is opened is asked for, and is in its own', async () => {
      await captureInto('A', 'a1');
      const { sendMessage } = globalThis.chrome.tabs;
      globalThis.chrome.tabs.sendMessage = async (tabId, message) => {
        if (message.type === 'END_TYPING') await append('typed');
        return { ok: true };
      };
      try {
        await open('B');
      } finally {
        globalThis.chrome.tabs.sendMessage = sendMessage;
      }
      assert.deepEqual(waiting(), { [ids('A').recording_id]: ['a1', 'typed'] });
    });

    /** Hold the recorder's injection, as a page slow to take the script does. */
    function holdInjection() {
      const { executeScript } = globalThis.chrome.scripting;
      let release;
      const held = new Promise((resolve) => (release = resolve));
      let reached;
      const arrived = new Promise((resolve) => (reached = resolve));
      globalThis.chrome.scripting.executeScript = async () => {
        reached();
        await held;
      };
      globalThis.chrome.tabs.query = async () => [{ id: TAB, url: 'https://a.example/' }];
      return {
        arrived,
        release() {
          globalThis.chrome.scripting.executeScript = executeScript;
          globalThis.chrome.tabs.query = async () => [];
          release();
        },
      };
    }

    for (const [what, start] of [
      ['a resume', () => fromPanel({ type: 'RECORDING_START', ...ids('A') })],
      [
        'a create',
        () => fromPanel({ type: 'RECORDING_CREATE', project_id: project.project_id, name: 'C' }),
      ],
    ]) {
      it(`${what} that ends after another recording was opened starts no capture there`, async () => {
        await open('A');
        const injection = holdInjection();
        const starting = start();
        await injection.arrived;
        await open('B');
        injection.release();
        await starting;
        assert.equal(storage.recording, false);
        assert.equal(storage.activeRecordingId, ids('B').recording_id);
      });
    }

    it('a create that another recording is opened during starts no capture there', async () => {
      await open('A');
      let opening;
      beforeMove = async () => {
        opening = open('B');
        await new Promise((resolve) => setTimeout(resolve, 5));
      };
      await fromPanel({ type: 'RECORDING_CREATE', project_id: project.project_id, name: 'C' });
      assert.equal((await opening).ok, true);
      assert.equal(storage.activeRecordingId, ids('B').recording_id);
      assert.equal(storage.recording, false);
    });

    it('a resume that ends after a pause starts no capture', async () => {
      await open('A');
      const injection = holdInjection();
      const starting = fromPanel({ type: 'RECORDING_START', ...ids('A') });
      await injection.arrived;
      await fromPanel({ type: 'RECORDING_STOP', ...ids('A') });
      injection.release();
      assert.deepEqual(await starting, { ok: false, error: 'Capture was stopped' });
      assert.equal(storage.recording, false);
    });

    it('a pause that waits for typing does not stop the capture started elsewhere meanwhile', async () => {
      await captureInto('A', 'a1');
      const { sendMessage } = globalThis.chrome.tabs;
      let release;
      const held = new Promise((resolve) => (release = resolve));
      globalThis.chrome.tabs.sendMessage = async () => {
        await held;
        return { ok: true };
      };
      let pausing;
      try {
        pausing = fromPanel({ type: 'RECORDING_STOP', ...ids('A') });
        await new Promise((resolve) => setTimeout(resolve, 5));
        globalThis.chrome.tabs.sendMessage = sendMessage;
        await open('B');
        await fromPanel({ type: 'RECORDING_START', ...ids('B') });
      } finally {
        globalThis.chrome.tabs.sendMessage = sendMessage;
        release();
      }
      assert.deepEqual(await pausing, { ok: false, error: 'Not the active recording' });
      assert.equal(storage.recording, true);
    });
  });
});
