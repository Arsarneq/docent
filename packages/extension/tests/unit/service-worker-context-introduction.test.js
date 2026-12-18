/**
 * service-worker-context-introduction.test.js — A tab's first action follows
 * its establishment (extension capture principles ECP-19).
 *
 * The worker writes a `context_switch` ahead of an action in a tab the
 * recording has not introduced, so a recording reads with every context
 * introduced (session format SF-10) also after the panel discarded the switch
 * into a tab (docent#1125). This suite imports the shipped worker behind a
 * fake `chrome` global with two tabs (the approach
 * `service-worker-write-path.test.js` takes) and drives it through the
 * messages a recorder and a panel send and the tab events the browser fires.
 *
 * Uses Node.js built-in test runner.
 */

import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { RECORDING_PREDICATES } from '../../../../scripts/sufficiency-lint.js';

const RUNTIME_ID = 'test-extension';
const TAB_A = 7;
const TAB_B = 8;
const TOP = 0;
const TABS = {
  [TAB_A]: { id: TAB_A, url: 'https://a.example/', title: 'A', active: false, windowId: 1 },
  [TAB_B]: { id: TAB_B, url: 'https://b.example/', title: 'B', active: false, windowId: 1 },
};

const storage = { projects: [], recording: false, pendingActions: [], pendingCount: 0 };
const session = {};
const listeners = {};
const noListener = { addListener() {} };
const storageWatchers = [];

const read = (store, keys) => {
  const list = keys == null ? Object.keys(store) : [].concat(keys);
  return structuredClone(
    Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]])),
  );
};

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
      get: async (keys) => read(storage, keys),
      set: async (items) => {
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
    session: {
      get: async (keys) => read(session, keys),
      set: async (items) => Object.assign(session, structuredClone(items)),
      remove: async (keys) => [].concat(keys).forEach((k) => delete session[k]),
    },
    onChanged: { addListener: (fn) => storageWatchers.push(fn) },
  },
  webNavigation: {
    onCompleted: noListener,
    onCommitted: noListener,
    onBeforeNavigate: noListener,
    getAllFrames: async () => [],
    getFrame: async () => null,
  },
  tabs: {
    onActivated: { addListener: (fn) => (listeners.activated = fn) },
    onCreated: noListener,
    onRemoved: noListener,
    query: async () => [],
    get: async (id) => structuredClone(TABS[id]),
    // END_TYPING and HELD_KEY_REPORTS: the frame has nothing left to write.
    sendMessage: async () => ({ ok: true }),
  },
  windows: { onFocusChanged: noListener, WINDOW_ID_NONE: -1 },
  scripting: { executeScript: async () => {} },
  alarms: { create() {}, clear() {}, onAlarm: noListener },
  sidePanel: { open: async () => {} },
};

const from = (tab) => ({ id: RUNTIME_ID, frameId: TOP, tab: { id: tab } });
const fromPanel = (message) =>
  new Promise((resolve) => listeners.message(message, { id: RUNTIME_ID }, resolve));
/** A click in the top frame of `tab`, as its recorder sends it. */
const clickIn = (tab, name) =>
  new Promise((resolve) => {
    listeners.message({ type: 'FRAME_READY' }, from(tab), () => {});
    listeners.message(
      { type: 'APPEND_ACTION', action: { type: 'click', name, timestamp: Date.now() } },
      from(tab),
      resolve,
    );
  });
/** The person brings `tab` to the front. */
async function activate(tab) {
  for (const t of Object.values(TABS)) t.active = t.id === tab;
  await listeners.activated({ tabId: tab, windowId: 1 });
}
const shape = (actions) => actions.map((a) => [a.type, a.context_id, a.name ?? null]);

let active;

describe('SERVICE WORKER: the switch ahead of a tab the recording has not introduced', () => {
  before(async () => {
    await import('../../background/service-worker.js');
    const { project } = await fromPanel({ type: 'PROJECT_CREATE', name: 'P' });
    active = { project_id: project.project_id };
  });

  beforeEach(async () => {
    const { recording } = await fromPanel({
      type: 'RECORDING_CREATE',
      ...active,
      name: `R${Date.now()}${Math.random()}`,
    });
    active = { project_id: active.project_id, recording_id: recording.recording_id };
    for (const t of Object.values(TABS)) t.active = t.id === TAB_A;
  });

  async function commit(narration) {
    const result = await fromPanel({ type: 'STEP_COMMIT', ...active, narration });
    assert.equal(result.ok, true, result.error);
  }

  function recordingLints() {
    const project = storage.projects.find((p) => p.project_id === active.project_id);
    const recording = project.recordings.find((r) => r.recording_id === active.recording_id);
    const check = RECORDING_PREDICATES.find((p) => p.id === 'context-introduced').check;
    return check(recording);
  }

  it('regression_1125_after_clear_the_next_action_in_a_tab_whose_switch_was_discarded_has_a_switch', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    await activate(TAB_B);
    await clickIn(TAB_B, 'discarded');
    await fromPanel({ type: 'RECORDING_CLEAR', ...active });

    await clickIn(TAB_B, 'b1');

    assert.deepEqual(shape(storage.pendingActions), [
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
    ]);
    const [introduced] = storage.pendingActions;
    assert.equal(introduced.source, TABS[TAB_B].url);
    assert.equal(introduced.title, 'B');
    await commit('b');
    assert.deepEqual(recordingLints(), []);
  });

  it("the recording's first action takes no switch, and an introduced tab takes none again", async () => {
    await clickIn(TAB_A, 'a1');
    await clickIn(TAB_A, 'a2');
    await activate(TAB_B);
    await clickIn(TAB_B, 'b1');
    assert.deepEqual(shape(storage.pendingActions), [
      ['click', TAB_A, 'a1'],
      ['click', TAB_A, 'a2'],
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
    ]);
  });

  it('a capture started again in a recording that holds actions switches ahead of its first action', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    await fromPanel({ type: 'RECORDING_STOP', ...active });
    for (const t of Object.values(TABS)) t.active = t.id === TAB_B;
    await fromPanel({ type: 'RECORDING_START', ...active });

    await clickIn(TAB_B, 'b1');

    assert.deepEqual(shape(storage.pendingActions), [
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
    ]);
  });

  it('the activation reported after the switch written ahead of an action in the tab is not written again', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    await fromPanel({ type: 'RECORDING_CLEAR', ...active });
    for (const t of Object.values(TABS)) t.active = t.id === TAB_B;
    // The page's click reaches the worker before the tab's activation does.
    await clickIn(TAB_B, 'b1');
    await listeners.activated({ tabId: TAB_B, windowId: 1 });

    assert.deepEqual(shape(storage.pendingActions), [
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
    ]);
  });
});
