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
const TAB_C = 9;
const TOP = 0;
const TABS = {
  [TAB_A]: { id: TAB_A, url: 'https://a.example/', title: 'A', active: false, windowId: 1 },
  [TAB_B]: { id: TAB_B, url: 'https://b.example/', title: 'B', active: false, windowId: 1 },
  [TAB_C]: { id: TAB_C, url: 'https://c.example/', title: 'C', active: false, windowId: 1 },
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
    onCreated: { addListener: (fn) => (listeners.created = fn) },
    onRemoved: { addListener: (fn) => (listeners.removed = fn) },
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
// A panel's requests come from the extension's own page (runtime ERT-7).
const PANEL = { id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}/sidepanel/index.html` };
const fromPanel = (message) => new Promise((resolve) => listeners.message(message, PANEL, resolve));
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
/**
 * The person opens `tab` (Ctrl+T): the browser reports it created, then
 * active. The clock then moves on past the worker's suppression of the
 * activations that follow a tab's creation, as a person's next click does.
 */
async function openTab(tab) {
  await listeners.created(structuredClone(TABS[tab]));
  await activate(tab);
  const now = Date.now;
  Date.now = () => now() + 60_000;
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
    return result;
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

  it('a tab only waiting actions introduced takes its switch in a re-record, since a Clear can take them away', async () => {
    await clickIn(TAB_A, 'a1');
    const { step } = await commit('a');
    await activate(TAB_B);
    await clickIn(TAB_B, 'waits');
    await fromPanel({ type: 'RECORDING_STOP', ...active });
    await fromPanel({ type: 'RECORDING_SET_ASIDE', ...active });
    await fromPanel({ type: 'RECORDING_START', ...active, rerecord: true });

    await clickIn(TAB_B, 'b1');

    assert.deepEqual(shape(storage.pendingActions), [
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
    ]);
    await fromPanel({
      type: 'STEP_COMMIT',
      ...active,
      narration: 'a again',
      logical_id: step.logical_id,
    });
    await fromPanel({ type: 'RECORDING_CLEAR', ...active });
    assert.deepEqual(recordingLints(), []);
  });

  it('the switch written ahead of an action takes the tab location masked as a navigate url is', async () => {
    const url = TABS[TAB_C].url;
    TABS[TAB_C].url = 'https://c.example/callback?access_token=s3cret#id_token=s3cret';
    try {
      await clickIn(TAB_A, 'a1');
      await clickIn(TAB_C, 'c1');
      const ahead = storage.pendingActions.filter(
        (a) => a.type === 'context_switch' && a.context_id === TAB_C,
      );
      assert.equal(ahead.length, 1);
      assert.equal(ahead[0].source.includes('s3cret'), false, ahead[0].source);
      assert.equal(ahead[0].source.startsWith('https://c.example/callback?access_token='), true);
    } finally {
      TABS[TAB_C].url = url;
    }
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

  it('a capture started again switches ahead of its first action in a tab the recording has not introduced', async () => {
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
  it('regression_1125_a_return_to_a_tab_after_opening_another_is_written', async () => {
    await clickIn(TAB_A, 'a1');
    await activate(TAB_B);
    await clickIn(TAB_B, 'b1');
    await openTab(TAB_C);

    await activate(TAB_B);
    await clickIn(TAB_B, 'b2');

    assert.deepEqual(shape(storage.pendingActions), [
      ['click', TAB_A, 'a1'],
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
      ['context_open', TAB_C, null],
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b2'],
    ]);
  });

  it('regression_1125_a_return_to_a_tab_a_switch_was_written_ahead_into_is_written', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    await fromPanel({ type: 'RECORDING_CLEAR', ...active });
    for (const t of Object.values(TABS)) t.active = t.id === TAB_B;
    await clickIn(TAB_B, 'b1');
    await openTab(TAB_C);

    await activate(TAB_B);

    assert.deepEqual(shape(storage.pendingActions), [
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
      ['context_open', TAB_C, null],
      ['context_switch', TAB_B, null],
    ]);
  });

  it("a close as the recording's first act leaves the next action in another tab its switch", async () => {
    await listeners.removed(TAB_A, { windowId: 1, isWindowClosing: false });
    for (const t of Object.values(TABS)) t.active = t.id === TAB_B;

    await clickIn(TAB_B, 'b1');

    assert.deepEqual(shape(storage.pendingActions), [
      ['context_close', TAB_A, null],
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b1'],
    ]);
  });
  it('regression_1125_a_capture_started_again_in_the_same_recording_writes_no_switch_into_a_tab_it_introduced', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    await fromPanel({ type: 'RECORDING_STOP', ...active });
    await fromPanel({ type: 'RECORDING_START', ...active });

    await clickIn(TAB_A, 'a2');

    assert.deepEqual(shape(storage.pendingActions), [['click', TAB_A, 'a2']]);
  });

  it('regression_1125_after_clear_a_tab_the_committed_steps_introduced_takes_no_switch', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    await activate(TAB_B);
    await clickIn(TAB_B, 'discarded');
    await fromPanel({ type: 'RECORDING_CLEAR', ...active });
    for (const t of Object.values(TABS)) t.active = t.id === TAB_A;

    await clickIn(TAB_A, 'a2');

    assert.deepEqual(shape(storage.pendingActions), [['click', TAB_A, 'a2']]);
  });

  it('after the browser started again, the first action in a tab the recording holds takes its switch', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    await fromPanel({ type: 'RECORDING_STOP', ...active });
    // A new browser session: session storage is empty, and a tab id the
    // recording holds can name another tab now.
    for (const key of Object.keys(session)) delete session[key];
    await fromPanel({ type: 'RECORDING_START', ...active });

    await clickIn(TAB_A, 'a2');

    assert.deepEqual(shape(storage.pendingActions), [
      ['context_switch', TAB_A, null],
      ['click', TAB_A, 'a2'],
    ]);
  });
  it('regression_1125_a_return_to_an_earlier_recording_keeps_its_tabs', async () => {
    await clickIn(TAB_A, 'a1');
    await commit('a');
    const first = active;
    const { recording } = await fromPanel({
      type: 'RECORDING_CREATE',
      project_id: active.project_id,
      name: `Other${Math.random()}`,
    });
    active = { project_id: active.project_id, recording_id: recording.recording_id };
    await clickIn(TAB_B, 'b1');
    await commit('b');
    await fromPanel({ type: 'RECORDING_STOP', ...active });
    await fromPanel({ type: 'RECORDING_OPEN', ...first });
    active = first;
    await fromPanel({ type: 'RECORDING_START', ...active });

    await clickIn(TAB_A, 'a2');
    await clickIn(TAB_B, 'b2');

    assert.deepEqual(shape(storage.pendingActions), [
      ['click', TAB_A, 'a2'],
      ['context_switch', TAB_B, null],
      ['click', TAB_B, 'b2'],
    ]);
  });

  it("a capture in another recording introduces none of the last one's tabs", async () => {
    await clickIn(TAB_A, 'a1');
    await activate(TAB_B);
    await clickIn(TAB_B, 'b1');
    await commit('a');
    const { recording } = await fromPanel({
      type: 'RECORDING_CREATE',
      project_id: active.project_id,
      name: `Other${Math.random()}`,
    });
    active = { project_id: active.project_id, recording_id: recording.recording_id };

    await clickIn(TAB_B, 'b2');
    await clickIn(TAB_A, 'a2');

    assert.deepEqual(shape(storage.pendingActions), [
      ['click', TAB_B, 'b2'],
      ['context_switch', TAB_A, null],
      ['click', TAB_A, 'a2'],
    ]);
  });
});
