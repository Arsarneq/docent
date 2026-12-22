/**
 * auto-sync-host.test.js — Smoke test for the extension background Auto-Sync
 * host (`background/service-worker.js`).
 *
 * Validates the extension side of the Auto-Sync background-host contract:
 *   - the host wires `chrome.alarms` (the ~60s backstop) + the shared
 *     cooldown-debounced scheduler in the SERVICE WORKER (where alarms and
 *     data-event hooks fire), not in a panel-only path.
 *   - a triggered cycle invokes the SAME shared `sync()` the manual
 *     panel path uses, through the SAME chrome-backed SyncStore, and persists the
 *     resulting `SyncState` durably so the panel, when next shown, reads it.
 *   - the cycle runs headless: it is driven by a background `chrome.alarms`
 *     event with no panel/DOM present, so Auto-Sync works with the UI closed.
 *
 * Approach: the service worker imports `chrome.*` + the shared sync modules at
 * module scope. We install fake `chrome.*` + `fetch` globals BEFORE importing the
 * SW, then drive the REAL module — its real shared scheduler and real shared
 * `sync()` — through the captured `chrome.alarms.onAlarm` seam. No panel, no DOM,
 * no mocked sync: the test asserts the genuine background contract end to end.
 *
 * The desktop equivalent of this contract is covered by the desktop host unit
 * tests (`packages/desktop/tests/unit/auto-sync-host.test.js`) and the
 * integration suite.
 *
 * Uses the Node.js built-in test runner.
 */

import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { BACKSTOP_INTERVAL_MS } from '../../shared/sync-scheduler.js';
import { loadSyncState, getSettings } from '../../shared/sync-store.js';
import { itemNow, shownItemDigest } from '../../shared/conflict-resolution.js';

// ─── Constants mirrored from the service worker ───────────────────

// chrome.storage.local key the chrome adapter persists the durable SyncState
// blob under (SYNC_STATE_KEY in sidepanel/adapter-chrome.js, SYNC_STATE_STORAGE_KEY
// in the SW). The panel reads its indicators from this key.
const SYNC_STATE_KEY = 'docentSyncState';
// The ~60s periodic backstop alarm name the SW registers.
const AUTO_SYNC_ALARM = 'docent-auto-sync-backstop';
// Where the SW's sync cycle reads the endpoint from (adapter-chrome SYNC_URL_KEY).
const SYNC_URL_KEY = 'docentSyncUrl';

// A minimal composed schema carrying the real `docent_format` stamp consts, so
// the shared `sync()`'s `stampFromSchema()` resolves rather than throwing, and a
// pushed payload passes the worker's generated validator when it is pulled back.
const STAMP = JSON.parse(
  readFileSync(new URL('../../shared/session.schema.json', import.meta.url), 'utf8'),
).$defs.docent_format.properties;
const SCHEMA = {
  $defs: {
    docent_format: {
      properties: {
        platform: { const: STAMP.platform.const },
        schema_version: { const: STAMP.schema_version.const },
      },
    },
  },
};

// ─── Fake chrome.* + fetch (installed before importing the SW) ────────────────

const storageData = {};
const sessionData = {};
const storageChangeListeners = [];
let alarmListener = null;
let messageListener = null;
/** The worker's `chrome.runtime.onConnect` listener, when it registers one. */
let connectListener = null;

const alarmCreateCalls = [];
const alarmClearCalls = [];
let fetchCalls = [];
/** Every message the worker sent by `chrome.runtime.sendMessage`, in order. */
let sentMessages = [];
/** A spec's sync server: answers every request but the schema while set. */
let syncServer = null;

function getFrom(store, keys) {
  const keyArr = Array.isArray(keys) ? keys : [keys];
  const result = {};
  for (const k of keyArr) {
    if (k in store) result[k] = store[k];
  }
  return result;
}

// A panel's requests come from the extension's own page (runtime ERT-7).
const PANEL = { id: 'test-id', url: 'chrome-extension://test-id/sidepanel/index.html' };

globalThis.chrome = {
  runtime: {
    id: 'test-id',
    onInstalled: { addListener() {} },
    onMessage: {
      addListener: (fn) => {
        messageListener = fn;
      },
    },
    onConnect: {
      addListener: (fn) => {
        connectListener = fn;
      },
    },
    // No panel is open in the browser in these cases but the ones a case
    // connects, which report their view as they connect.
    getContexts: async () => [],
    getURL: (path) => {
      // The adapter loads the validator via dynamic import() of this URL. Node's
      // ESM loader rejects a `chrome-extension://` scheme, so hand back an
      // importable data: module exporting a permissive validator — the real
      // graceful-degradation path (catch → null) would otherwise just log noise.
      if (path.endsWith('validate-extension.js')) {
        return `data:text/javascript,${encodeURIComponent('export default () => true;')}`;
      }
      return `chrome-extension://test-id/${path}`;
    },
    sendMessage: async (message) => {
      sentMessages.push(message);
      return {};
    },
  },
  action: { onClicked: { addListener() {} } },
  storage: {
    local: {
      get: async (keys) => getFrom(storageData, keys),
      set: async (obj) => {
        Object.assign(storageData, obj);
      },
      remove: async (keys) => {
        const keyArr = Array.isArray(keys) ? keys : [keys];
        for (const k of keyArr) delete storageData[k];
      },
    },
    session: {
      get: async (keys) => getFrom(sessionData, keys),
      set: async (obj) => {
        Object.assign(sessionData, obj);
      },
      remove: async (keys) => {
        const keyArr = Array.isArray(keys) ? keys : [keys];
        for (const k of keyArr) delete sessionData[k];
      },
    },
    onChanged: {
      addListener: (fn) => storageChangeListeners.push(fn),
    },
  },
  webNavigation: {
    onCompleted: { addListener() {} },
    onCommitted: { addListener() {} },
    onBeforeNavigate: { addListener() {} },
    getAllFrames: async () => [],
  },
  tabs: {
    onActivated: { addListener() {} },
    onCreated: { addListener() {} },
    onRemoved: { addListener() {} },
    query: async () => [],
    get: async () => ({}),
  },
  scripting: { executeScript: async () => {} },
  windows: { onFocusChanged: { addListener() {} } },
  alarms: {
    create: (name, opts) => {
      alarmCreateCalls.push({ name, opts });
    },
    clear: (name) => {
      alarmClearCalls.push(name);
    },
    // The browser holds no alarm when the trigger is wired: each start sets it.
    get: async () => undefined,
    onAlarm: {
      addListener: (fn) => {
        alarmListener = fn;
      },
    },
  },
  sidePanel: { open: async () => {} },
};

// Parse a fetch URL for exact pathname/origin matching, rather than substring
// checks on the raw URL (which a host could sit before/after — flagged by CodeQL).
// Falls back to a dummy base so a relative URL still parses.
function parseUrl(u) {
  try {
    return new URL(u);
  } catch {
    return new URL(u, 'http://localhost');
  }
}

globalThis.fetch = async (url, opts) => {
  const u = String(url);
  fetchCalls.push(u);
  const { pathname } = parseUrl(u);
  if (pathname.endsWith('/session.schema.json')) {
    return { ok: true, status: 200, json: async () => SCHEMA, text: async () => '' };
  }
  if (syncServer) return syncServer(pathname, opts);
  // The shared sync()'s pull phase fetches the manifest at `${serverUrl}/projects`.
  // An empty manifest means a complete, no-op cycle that still persists SyncState.
  if (pathname === '/projects') {
    return { ok: true, status: 200, json: async () => [], text: async () => '' };
  }
  return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
};

// ─── Drive the REAL service worker ────────────────────────────────────────────

// Import after the globals are in place; module-scope listeners + the boot IIFE
// run on import.
await import('../../background/service-worker.js');

// A real-timer tick that also drains the microtask queue between async awaits.
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(predicate, { tries = 100 } = {}) {
  for (let i = 0; i < tries; i++) {
    if (predicate()) return;
    await tick();
  }
  throw new Error('waitFor: condition not met in time');
}

/** Did the SW pull the sync manifest at exactly `${origin}/projects`? */
function fetchedManifestFrom(origin) {
  return fetchCalls.some((u) => {
    const parsed = parseUrl(u);
    return parsed.origin === origin && parsed.pathname === '/projects';
  });
}

/** A complete SyncState blob with Auto-Sync toggled as requested. */
function syncStateBlob(autoSync) {
  return {
    schema: 1,
    baselines: {},
    snapshots: {},
    reviews: {},
    conflicts: {},
    dismissedIncoming: {},
    settings: {
      autoAcceptUpdates: false,
      autoAcceptDeletions: false,
      autoSync,
      // A passing Connection_Test is the gate that lets Auto-Sync be on.
      connectionTest: autoSync ? 'pass' : null,
      testedSettingsFingerprint: null,
    },
  };
}

/**
 * Toggle the persisted `autoSync` setting and fire the `chrome.storage.onChanged`
 * listener the SW uses to reconcile its background trigger. Enabling
 * starts the trigger (and registers the alarm); disabling tears it down and
 * resets the shared cooldown so the next enable can dispatch immediately.
 */
async function setAutoSync(enabled) {
  const prevCreate = alarmCreateCalls.length;
  const prevClear = alarmClearCalls.length;
  const blob = syncStateBlob(enabled);
  storageData[SYNC_STATE_KEY] = blob;
  for (const fn of storageChangeListeners) {
    fn({ [SYNC_STATE_KEY]: { newValue: blob } }, 'local');
  }
  // reconcileAutoSync is async (loads state, then starts/stops the trigger).
  if (enabled) {
    await waitFor(() => alarmCreateCalls.length > prevCreate);
  } else {
    await waitFor(() => alarmClearCalls.length > prevClear);
  }
}

/** Fire the background ~60s backstop alarm, the SW's headless trigger source. */
function fireBackstopAlarm() {
  assert.equal(
    typeof alarmListener,
    'function',
    'SW must register a chrome.alarms.onAlarm listener',
  );
  alarmListener({ name: AUTO_SYNC_ALARM });
}

describe('extension background Auto-Sync host (service worker)', () => {
  before(async () => {
    // Let the boot IIFE (reconcileAutoSync over an empty store → Auto-Sync OFF)
    // settle before the suite runs.
    await tick();
    await tick();
  });

  beforeEach(() => {
    fetchCalls = [];
    sentMessages = [];
  });

  it('wires chrome.alarms + the shared scheduler in the SW, not a panel-only path', async () => {
    // The background trigger sources are registered in the service worker itself:
    // the alarm seam (the ~60s backstop) and the data-event seam (the onMessage
    // dispatcher), plus the autoSync-toggle observer.
    assert.equal(typeof alarmListener, 'function', 'chrome.alarms.onAlarm wired in the SW');
    assert.equal(typeof messageListener, 'function', 'data-event seam (onMessage) wired in the SW');
    assert.ok(storageChangeListeners.length >= 1, 'autoSync-toggle observer wired in the SW');

    // Enabling Auto-Sync registers the ~60s backstop alarm through the shared
    // scheduler's wire(), at the shared backstop interval.
    await setAutoSync(true);
    const created = alarmCreateCalls.find((c) => c.name === AUTO_SYNC_ALARM);
    assert.ok(created, 'the ~60s backstop alarm is registered when Auto-Sync turns on');
    assert.equal(
      created.opts.periodInMinutes,
      BACKSTOP_INTERVAL_MS / 60000,
      'the alarm uses the shared backstop interval',
    );

    await setAutoSync(false);
    assert.ok(
      alarmClearCalls.includes(AUTO_SYNC_ALARM),
      'turning Auto-Sync off tears the backstop alarm down',
    );
  });

  it('a triggered cycle invokes the shared sync() and persists SyncState the panel reads', async () => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    await setAutoSync(true);

    fireBackstopAlarm();

    // The cycle routes through the SHARED sync() — proven by its pull-first
    // manifest fetch against the configured endpoint — not a panel message path.
    await waitFor(() => fetchedManifestFrom('https://sync.test'));
    // The only message the worker sends is the notice to open panels that the
    // cycle has ended; the cycle itself runs in-process.
    assert.deepEqual(
      sentMessages.filter((m) => m?.type !== 'SYNC_CYCLE_ENDED'),
      [],
      'the SW ran sync() in-process, not via a panel message',
    );

    // sync() persisted the resulting SyncState through the SAME chrome-backed
    // store the panel uses; the panel reads it via the shared loadSyncState().
    await waitFor(() => storageData[SYNC_STATE_KEY] && storageData[SYNC_STATE_KEY].schema === 1);
    const panelStore = { load: async () => storageData[SYNC_STATE_KEY] };
    const stateAsPanelReadsIt = await loadSyncState(panelStore);
    assert.equal(
      stateAsPanelReadsIt.schema,
      1,
      'a normalized SyncState is persisted for the panel',
    );
    assert.equal(
      getSettings(stateAsPanelReadsIt).autoSync,
      true,
      'the persisted SyncState the panel reads carries the live Auto-Sync setting',
    );

    await setAutoSync(false);
  });

  // SP-23: an authentication failure during an automatic cycle turns Auto-Sync
  // off and stores the failed-auth outcome in place of the pass, for the
  // settings it was taken against, so the panel prompts a re-test.
  it('regression_noissue_an_automatic_cycle_rejected_for_its_key_turns_auto_sync_off', async () => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    await setAutoSync(true);
    storageData[SYNC_STATE_KEY].settings.testedSettingsFingerprint = 'tested';
    const clearsBefore = alarmClearCalls.length;
    syncServer = async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
      text: async () => '',
    });
    try {
      fireBackstopAlarm();
      await waitFor(() => getSettings(storageData[SYNC_STATE_KEY]).autoSync === false);
    } finally {
      syncServer = null;
    }

    const settings = getSettings(storageData[SYNC_STATE_KEY]);
    assert.equal(settings.connectionTest, 'auth');
    assert.equal(settings.testedSettingsFingerprint, 'tested');
    // The worker tore its own trigger down; the store already reads off.
    assert.ok(alarmClearCalls.length > clearsBefore, 'the background trigger is stopped');
  });

  // SP-21: a recording close is leaving the recording view; a capture stop
  // the panel sends while the recording stays shown is not one.
  it('regression_noissue_leaving_the_recording_view_requests_a_cycle_and_a_stop_does_not', async () => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    await setAutoSync(true);
    const panel = connectPanel('a-panel');
    try {
      panel.show('shown-recording');
      const response = await new Promise((resolve) =>
        messageListener(
          { type: 'RECORDING_STOP', project_id: 'shown', recording_id: 'shown-recording' },
          PANEL,
          resolve,
        ),
      );
      assert.equal(response.ok, true, 'capture is off, so the stop is answered ok');
      for (let i = 0; i < 20; i++) await tick();
      assert.equal(fetchedManifestFrom('https://sync.test'), false, 'no cycle for the stop');

      panel.show(null);
      await waitFor(() => fetchedManifestFrom('https://sync.test'));
    } finally {
      panel.close();
      await setAutoSync(false);
    }
  });

  it('regression_noissue_a_panel_that_leaves_for_another_recording_requests_a_cycle', async () => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    await setAutoSync(true);
    const panel = connectPanel('another-panel');
    try {
      panel.show('first-recording');
      for (let i = 0; i < 20; i++) await tick();
      assert.equal(fetchedManifestFrom('https://sync.test'), false);
      panel.show('second-recording');
      await waitFor(() => fetchedManifestFrom('https://sync.test'));
    } finally {
      panel.close();
      await setAutoSync(false);
    }
  });

  it('regression_noissue_a_leave_a_panel_reports_on_a_new_port_requests_a_cycle', async () => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    await setAutoSync(true);
    const first = connectPanel('reconnected-panel');
    const again = connectPanel('reconnected-panel');
    try {
      first.show('shown-recording');
      // The port dropped; the panel's next report, on a new port, leaves.
      first.close();
      again.show(null);
      await waitFor(() => fetchedManifestFrom('https://sync.test'));
    } finally {
      again.close();
      await setAutoSync(false);
    }
  });

  it('regression_noissue_closing_a_panel_that_shows_a_recording_requests_no_cycle', async () => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    await setAutoSync(true);
    const panel = connectPanel('closing-panel');
    try {
      panel.show('shown-recording');
      panel.close();
      for (let i = 0; i < 20; i++) await tick();
      assert.equal(fetchedManifestFrom('https://sync.test'), false);
    } finally {
      await setAutoSync(false);
    }
  });

  it('regression_noissue_a_panel_that_reports_the_same_recording_again_requests_no_cycle', async () => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    await setAutoSync(true);
    const first = connectPanel('one-panel');
    const again = connectPanel('one-panel');
    try {
      first.show('shown-recording');
      // The port dropped and the panel opened a new one, still on the recording.
      first.close();
      again.show('shown-recording');
      again.show('shown-recording');
      for (let i = 0; i < 20; i++) await tick();
      assert.equal(fetchedManifestFrom('https://sync.test'), false);
    } finally {
      again.close();
      await setAutoSync(false);
    }
  });

  it('a data event from a sender that is not an extension page is refused and requests no cycle (runtime ERT-7)', async () => {
    const origin = 'https://sync-refused.test';
    storageData[SYNC_URL_KEY] = origin;
    await setAutoSync(true);
    try {
      // A data event that changes nothing here: no project has this id.
      const event = { type: 'PROJECT_DELETE', project_id: 'no-such-project' };
      const recorder = {
        id: 'test-id',
        url: 'https://example.test/form',
        tab: { id: 7 },
        frameId: 0,
      };
      const refused = await new Promise((resolve) => messageListener(event, recorder, resolve));
      assert.deepEqual(refused, { ok: false, error: 'Not sent from an extension page' });
      for (let i = 0; i < 100; i++) await tick();
      assert.equal(fetchedManifestFrom(origin), false, 'a refused data event requests no cycle');

      // The same message from the panel does, so the wait above was long enough.
      await new Promise((resolve) => messageListener(event, PANEL, resolve));
      await waitFor(() => fetchedManifestFrom(origin));
    } finally {
      await setAutoSync(false);
    }
  });

  it('runs the cycle headless with the UI/panel closed', async () => {
    // The host lives in the service worker, independent of the panel: there is no
    // DOM and no panel surface in this context, yet a background alarm still
    // drives a full shared cycle that persists state for the panel to read later.
    assert.equal(typeof document, 'undefined', 'no DOM present — the panel is closed');
    assert.equal(typeof window, 'undefined', 'no panel/window surface present');

    storageData[SYNC_URL_KEY] = 'https://sync.test';
    delete storageData[SYNC_STATE_KEY];
    await setAutoSync(true); // resets the shared cooldown, then re-arms the alarm

    fireBackstopAlarm();

    await waitFor(() => fetchedManifestFrom('https://sync.test'));
    await waitFor(() => storageData[SYNC_STATE_KEY] && storageData[SYNC_STATE_KEY].schema === 1);
    assert.ok(
      storageData[SYNC_STATE_KEY],
      'a headless background cycle persisted SyncState with no UI present',
    );

    await setAutoSync(false);
  });

  // Regression: #879 — a background cycle whose merge drops the active
  // recording left capture on and no open panel looked again. A capture
  // started while a cycle runs now halts the cycle in its reconcile step, so
  // no merge drops the recording it records into; the panels are still told.
  it('regression_879_a_capture_started_while_a_cycle_is_held_halts_it_and_the_panels_are_told', async () => {
    const ask = (message) => new Promise((resolve) => messageListener(message, PANEL, resolve));
    const stored = new Map();
    let held = null;
    syncServer = async (pathname, opts) => {
      if (held) await held;
      const reply = (body, status = 200) => ({
        ok: status < 400,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      const id = pathname.match(/^\/projects\/([^/]+)$/)?.[1];
      if (id && opts?.method === 'PUT') {
        stored.set(decodeURIComponent(id), JSON.parse(opts.body));
        return reply({});
      }
      if (id) return stored.has(id) ? reply(stored.get(id)) : reply({}, 404);
      if (pathname === '/projects')
        return reply(
          [...stored.values()].map((p) => ({
            project_id: p.project.project_id,
            name: p.project.name,
            last_modified: '2026-01-01T00:00:00.000Z',
          })),
        );
      return reply({});
    };
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    /** One whole cycle, the trigger re-armed first so its cooldown lets it run now. */
    const cycle = async () => {
      const blob = storageData[SYNC_STATE_KEY] ?? syncStateBlob(true);
      for (const autoSync of [false, true]) {
        const next = {
          ...blob,
          settings: {
            ...blob.settings,
            autoSync,
            connectionTest: 'pass',
            autoAcceptDeletions: true,
          },
        };
        storageData[SYNC_STATE_KEY] = next;
        const before = alarmCreateCalls.length;
        for (const fn of storageChangeListeners)
          fn({ [SYNC_STATE_KEY]: { newValue: next } }, 'local');
        // Turning it off is a no-op where it is already off, so only the
        // turn on is waited for.
        if (autoSync) await waitFor(() => alarmCreateCalls.length > before);
        else for (let i = 0; i < 5; i++) await tick();
      }
      const ended = fetchCalls.length;
      fireBackstopAlarm();
      await waitFor(() => fetchCalls.length > ended);
    };
    try {
      const { project } = await ask({ type: 'PROJECT_CREATE', name: 'P' });
      const { recording } = await ask({
        type: 'RECORDING_CREATE',
        project_id: project.project_id,
        name: 'R',
      });
      const ids = { project_id: project.project_id, recording_id: recording.recording_id };
      await ask({ type: 'RECORDING_STOP', ...ids });
      // No recording active while the cycles start, so none is locked.
      await ask({ type: 'PROJECT_OPEN', project_id: project.project_id });

      await cycle(); // pushes P
      await waitFor(() => stored.size === 1, { tries: 500 });
      await cycle(); // pulls P back: agreed, so R has a baseline
      await waitFor(() => storageData[SYNC_STATE_KEY]?.baselines?.[project.project_id], {
        tries: 500,
      });

      // Another client deletes R; this cycle is held at its first request
      // while the person opens R and records in it.
      for (const payload of stored.values()) payload.recordings = [];
      let release;
      held = new Promise((resolve) => (release = resolve));
      sentMessages = [];
      await cycle();
      await ask({ type: 'RECORDING_OPEN', ...ids });
      await ask({ type: 'RECORDING_START', ...ids });
      assert.equal(storageData.recording, true, 'recording before the cycle ends');
      held = null;
      release();

      // The capture halts the cycle in its reconcile step (sync protocol
      // SP-7): the recording stays, capture stays on, and the panels are told
      // the cycle ended.
      await waitFor(() => sentMessages.some((m) => m?.type === 'SYNC_CYCLE_ENDED'), {
        tries: 500,
      });
      assert.equal(storageData.projects[0].recordings.length, 1, 'the recording stays');
      assert.equal(storageData.recording, true, 'capture stays on');
    } finally {
      syncServer = null;
      await setAutoSync(false);
    }
  });
});

/**
 * A side panel's long-lived connection to the worker. The panel reports the
 * recording its recording view shows (`recording_id`, or null on any other
 * view) with the panel's id; closing the panel ends the connection. A worker that registers no
 * connection listener receives none of it.
 */
function connectPanel(panelId) {
  const messageListeners = [];
  const disconnectListeners = [];
  const port = {
    name: 'docent-panel',
    sender: PANEL,
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    postMessage() {},
  };
  if (connectListener) connectListener(port);
  return {
    show(recording_id) {
      for (const fn of messageListeners)
        fn({ type: 'PANEL_VIEW', recording_id, panel_id: panelId }, port);
    },
    close() {
      for (const fn of disconnectListeners) fn(port);
    },
  };
}

// Regression: #912 — the worker locked the recording last opened, also after
// the person had left it, so a sync neither applied nor offered a change to
// it. A sync locks the recordings a panel's recording view shows, and a
// recording the person has left is locked only while pending actions wait
// for it (sync protocol SP-7; these cases have none).
describe('the recordings a sync locks', () => {
  const ask = (message) => new Promise((resolve) => messageListener(message, PANEL, resolve));
  let stored;

  /** One whole cycle, the trigger re-armed first so its cooldown lets it run now. */
  async function cycle() {
    const blob = storageData[SYNC_STATE_KEY] ?? syncStateBlob(true);
    for (const autoSync of [false, true]) {
      const next = {
        ...blob,
        settings: { ...blob.settings, autoSync, connectionTest: 'pass' },
      };
      storageData[SYNC_STATE_KEY] = next;
      const before = alarmCreateCalls.length;
      for (const fn of storageChangeListeners)
        fn({ [SYNC_STATE_KEY]: { newValue: next } }, 'local');
      if (autoSync) await waitFor(() => alarmCreateCalls.length > before);
      else for (let i = 0; i < 5; i++) await tick();
    }
    const ended = sentMessages.length;
    fireBackstopAlarm();
    await waitFor(() => sentMessages.slice(ended).some((m) => m?.type === 'SYNC_CYCLE_ENDED'), {
      tries: 500,
    });
  }

  /** A project with one recording, agreed with the server; capture off, nothing active. */
  async function agreedRecording(name) {
    const { project } = await ask({ type: 'PROJECT_CREATE', name });
    const { recording } = await ask({
      type: 'RECORDING_CREATE',
      project_id: project.project_id,
      name: `${name} recording`,
    });
    const ids = { project_id: project.project_id, recording_id: recording.recording_id };
    await ask({ type: 'RECORDING_STOP', ...ids });
    await ask({ type: 'PROJECT_OPEN', project_id: project.project_id });
    await cycle(); // pushes it
    await cycle(); // pulls it back: agreed
    assert.ok(storageData[SYNC_STATE_KEY]?.baselines?.[project.project_id], 'agreed');
    return ids;
  }

  /** Another client renames the recording: a change held for review when not locked. */
  function renameOnServer({ project_id }) {
    stored.get(project_id).recordings[0].name = 'Renamed elsewhere';
  }

  const reviewed = ({ project_id, recording_id }) =>
    Object.keys(storageData[SYNC_STATE_KEY]?.reviews ?? {}).includes(
      `${project_id}:${recording_id}`,
    );

  beforeEach(() => {
    stored = new Map();
    syncServer = async (pathname, opts) => {
      const reply = (body, status = 200) => ({
        ok: status < 400,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      const id = pathname.match(/^\/projects\/([^/]+)$/)?.[1];
      if (id && opts?.method === 'PUT') {
        stored.set(decodeURIComponent(id), JSON.parse(opts.body));
        return reply({});
      }
      if (id) return stored.has(id) ? reply(structuredClone(stored.get(id))) : reply({}, 404);
      if (pathname === '/projects')
        return reply(
          [...stored.values()].map((p) => ({
            project_id: p.project.project_id,
            name: p.project.name,
            last_modified: '2026-01-01T00:00:00.000Z',
          })),
        );
      return reply({});
    };
    storageData[SYNC_URL_KEY] = 'https://sync.test';
  });

  it('regression_912_a_recording_opened_and_left_takes_incoming_changes', async () => {
    try {
      const ids = await agreedRecording('Opened and left');
      // The person opens the recording and leaves it for the list.
      await ask({ type: 'RECORDING_OPEN', ...ids });
      await ask({ type: 'RECORDING_STOP', ...ids });
      const panel = connectPanel();
      panel.show(null);
      renameOnServer(ids);

      await cycle();

      assert.ok(reviewed(ids), 'the change to the recording left is offered for review');
      panel.close();
    } finally {
      syncServer = null;
      await setAutoSync(false);
    }
  });

  // Regression: #948 — accepting the server's deletion of a project put null
  // in its place in the worker's projects, and every later cycle stopped on it.
  it('regression_948_a_project_deletion_held_by_a_shown_recording_then_accepted_leaves_the_projects_only', async () => {
    try {
      const ids = await agreedRecording('Doomed');
      const kept = await agreedRecording('Kept');
      const others = storageData.projects
        .map((p) => p.project_id)
        .filter((id) => id !== ids.project_id);
      assert.ok(others.includes(kept.project_id));
      const assertOnlyDoomedGone = () =>
        assert.deepEqual(
          storageData.projects.map((p) => p?.project_id ?? null),
          others,
        );
      const panel = connectPanel();
      panel.show(ids.recording_id);
      stored.delete(ids.project_id);

      await cycle();
      assert.ok(
        storageData.projects.some((p) => p?.project_id === ids.project_id),
        'held whole while its recording is shown',
      );

      panel.show(null);
      await cycle();
      assert.ok(
        Object.keys(storageData[SYNC_STATE_KEY]?.reviews ?? {}).includes(ids.project_id),
        'the deletion is offered for review',
      );

      const decided = await ask({
        type: 'SYNC_DECIDE',
        action: 'accept',
        unitRef: ids.project_id,
        shown: shownItemDigest(
          itemNow(storageData[SYNC_STATE_KEY], ids.project_id, storageData.projects).item,
        ),
      });
      assert.equal(decided.applied, true);
      assertOnlyDoomedGone();

      const run = await ask({ type: 'SYNC_RUN', cycle: 'after-accept' });
      assert.equal(run.result.halted, false);
      assertOnlyDoomedGone();
      panel.close();
    } finally {
      syncServer = null;
      await setAutoSync(false);
    }
  });

  it('regression_912_a_recording_a_panel_shows_is_locked_until_the_panel_closes', async () => {
    try {
      const other = await agreedRecording('Shown elsewhere');
      const ids = await agreedRecording('Shown');
      // A panel shows "Shown"; the recording last opened is another one.
      await ask({ type: 'RECORDING_OPEN', ...other });
      await ask({ type: 'RECORDING_STOP', ...other });
      await ask({ type: 'RECORDING_OPEN', ...ids });
      await ask({ type: 'RECORDING_STOP', ...ids });
      await ask({ type: 'RECORDING_OPEN', ...other });
      await ask({ type: 'RECORDING_STOP', ...other });
      const panel = connectPanel();
      panel.show(ids.recording_id);
      renameOnServer(ids);

      await cycle();
      assert.equal(reviewed(ids), false, 'the recording a panel shows is locked');

      panel.close();
      await cycle();
      assert.ok(reviewed(ids), 'once the panel closes, the change is offered for review');
    } finally {
      syncServer = null;
      await setAutoSync(false);
    }
  });
});

// Every sync runs in the worker: a panel asks for a manual one by SYNC_RUN, and
// takes decisions and sync-setting changes there too, so the worker is the one
// writer of the projects and the sync state (extension runtime).
describe('a sync, a decision or a setting a panel asks the worker for', () => {
  const ask = (message) => new Promise((resolve) => messageListener(message, PANEL, resolve));

  beforeEach(() => {
    storageData[SYNC_URL_KEY] = 'https://sync.test';
    storageData[SYNC_STATE_KEY] = syncStateBlob(false);
  });

  it('runs a manual sync as the worker cycle, and the end notice names that cycle', async () => {
    sentMessages = [];
    const response = await ask({ type: 'SYNC_RUN', cycle: 'cycle-a' });

    assert.equal(response.ok, true);
    assert.equal(response.result.halted, false);
    assert.ok(
      sentMessages.some((m) => m?.type === 'SYNC_CYCLE_ENDED' && m.cycle === 'cycle-a'),
      'the notice carries the cycle id',
    );
  });

  // Regression: #947 — the panel's sync summary named a skipped project as
  // "undefined": the result's entries were errors, and an error's message is
  // lost when the browser serializes the answer for the panel.
  it('regression_947_a_sync_answer_keeps_what_a_panel_reads_of_a_skipped_and_a_failed_project', async () => {
    const newer = '0190a3b2-7c1e-7000-8000-000000000001';
    const broken = '0190a3b2-7c1e-7000-8000-000000000002';
    syncServer = async (pathname) => {
      const reply = (body, status = 200) => ({
        ok: status < 400,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      if (pathname === '/projects')
        return reply([
          { project_id: newer, name: 'Newer', last_modified: '2026-01-01T00:00:00.000Z' },
          { project_id: broken, name: 'Broken', last_modified: '2026-01-01T00:00:00.000Z' },
        ]);
      if (pathname === `/projects/${newer}`)
        return reply({
          docent_format: { platform: STAMP.platform.const, schema_version: '99.0.0' },
          project: { project_id: newer, name: 'Newer' },
        });
      if (pathname === `/projects/${broken}`) return reply({}, 500);
      return reply({});
    };
    try {
      // What reaches the panel: the answer as the browser serializes a message.
      const { result } = JSON.parse(
        JSON.stringify(await ask({ type: 'SYNC_RUN', cycle: 'cycle-plain' })),
      );
      const skipped = result.mismatched.find((m) => m.projectName === 'Newer');
      assert.ok(skipped, `a skipped project is reported: ${JSON.stringify(result.mismatched)}`);
      assert.match(skipped.message, /^Skipped "Newer": /);
      assert.equal(skipped.name, 'SyncError');
      assert.equal(skipped.status, null);
      const failed = result.errors.find((e) => e.projectName === 'Broken');
      assert.ok(failed, `a failed project is reported: ${JSON.stringify(result.errors)}`);
      assert.equal(failed.message, 'Failed to fetch project "Broken" with status 500');
      assert.equal(failed.status, 500);
    } finally {
      syncServer = null;
    }
  });

  it('holds a panel message that arrives in the reconcile step until the step ends', async () => {
    const realGet = globalThis.chrome.storage.local.get;
    let reached;
    const atStep = new Promise((resolve) => (reached = resolve));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    // The step reads the sync state once it holds the panel messages off.
    globalThis.chrome.storage.local.get = async (keys) => {
      if ([].concat(keys).includes(SYNC_STATE_KEY)) {
        reached();
        await held;
      }
      return realGet(keys);
    };
    try {
      const run = ask({ type: 'SYNC_RUN', cycle: 'cycle-b' });
      await atStep;
      globalThis.chrome.storage.local.get = realGet;
      let answered = false;
      const create = ask({ type: 'PROJECT_CREATE', name: 'Made in the step' }).then((r) => {
        answered = true;
        return r;
      });
      for (let i = 0; i < 20; i++) await tick();
      assert.equal(answered, false, 'held off while the step runs');

      release();
      assert.equal((await run).ok, true);
      assert.equal((await create).ok, true);
      assert.ok(
        storageData.projects.some((p) => p.name === 'Made in the step'),
        'kept',
      );
    } finally {
      globalThis.chrome.storage.local.get = realGet;
      release();
    }
  });

  it('writes a sync-setting change into the sync state', async () => {
    const response = await ask({
      type: 'SYNC_SETTINGS_SET',
      patch: { autoAcceptUpdates: true },
    });

    assert.equal(response.ok, true);
    assert.equal(getSettings(storageData[SYNC_STATE_KEY]).autoAcceptUpdates, true);
    assert.equal((await ask({ type: 'SYNC_SETTINGS_SET' })).ok, false, 'no patch, no change');
  });

  it('answers a decision on an item that is gone without applying it', async () => {
    const response = await ask({ type: 'SYNC_DECIDE', action: 'accept', unitRef: 'p:r' });
    assert.deepEqual(response, {
      ok: true,
      applied: false,
      unitRef: 'p:r',
      kind: null,
      reason: 'not-found',
    });
    assert.equal(
      (await ask({ type: 'SYNC_DECIDE', action: 'resolve', unitRef: 'p:r', side: 'mine' })).ok,
      false,
      'a side that is neither is refused',
    );
  });
});
