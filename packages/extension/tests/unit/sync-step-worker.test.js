/**
 * sync-step-worker.test.js: what the service worker knows of the person's live
 * work at a sync cycle's reconcile step, also across a start of the worker.
 *
 * The browser stops an idle worker and starts it again for the next event, so
 * each case may start the worker module afresh (`startWorker`) over the storage
 * the previous one left: the listeners the fresh module registers replace the
 * old ones, as a new worker's do. A side panel is a fake document that holds a
 * port to the worker and reports the recording its view shows (`openPanel`);
 * `chrome.runtime.getContexts` lists the panels open in the browser. The sync
 * server is a map in this file.
 *
 * Covered: a recording that holds pending actions is locked while it holds
 * them, shown or not; a recording a panel shows is locked at a step right after
 * a start, before the panel's port is back; a panel that does not report its
 * view, or a panel message that does not end, halts the cycle within the
 * step's bound with nothing written, and the panels' messages are answered
 * again; a recording counts as shown from the answer that opened it until its
 * panel reports its view; a start keeps the backstop alarm it finds; and a
 * conflict resolved while a cycle is held stays resolved.
 *
 * Uses the Node.js built-in test runner.
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SYNC_STATE_KEY = 'docentSyncState';
const SYNC_URL_KEY = 'docentSyncUrl';
const AUTO_SYNC_ALARM = 'docent-auto-sync-backstop';
// The longest the worker waits, in the reconcile step, for the panels'
// messages to end and for each open panel to report its view.
const STEP_BOUND_MS = 5000;
const PANEL_URL = 'chrome-extension://test-id/sidepanel/index.html';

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

// ─── Fake chrome.* and fetch ───────────────────────────────────────────────────

let storageData = {};
let storageChangeListeners = [];
let messageListener = null;
let connectListener = null;
let alarmListener = null;
/** The alarms the browser holds, by name, kept across worker starts. */
let alarms = new Map();
let alarmCreates = [];
/** The panels open in the browser: their document ids. */
let openDocuments = [];
let contextQueries = 0;
/** A storage write that a case stalls: `{ key, release }`. */
let stalledWrite = null;

function getFrom(store, keys) {
  const result = {};
  for (const k of keys == null ? Object.keys(store) : [].concat(keys)) {
    if (k in store) result[k] = store[k];
  }
  return result;
}

globalThis.chrome = {
  runtime: {
    id: 'test-id',
    onInstalled: { addListener() {} },
    onMessage: { addListener: (fn) => (messageListener = fn) },
    onConnect: { addListener: (fn) => (connectListener = fn) },
    getURL: (path) => `chrome-extension://test-id/${path}`,
    sendMessage: async () => ({}),
    getContexts: async () => {
      contextQueries += 1;
      return openDocuments.map((documentId) => ({
        contextType: 'SIDE_PANEL',
        documentId,
        documentUrl: PANEL_URL,
      }));
    },
  },
  action: { onClicked: { addListener() {} } },
  storage: {
    local: {
      get: async (keys) => getFrom(storageData, keys),
      set: async (obj) => {
        if (stalledWrite && stalledWrite.key in obj) {
          const { held } = stalledWrite;
          stalledWrite = null;
          await held;
        }
        Object.assign(storageData, obj);
      },
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete storageData[k];
      },
      getBytesInUse: async () => 0,
    },
    session: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
    },
    onChanged: { addListener: (fn) => storageChangeListeners.push(fn) },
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
    create: (name, info) => {
      alarmCreates.push(name);
      alarms.set(name, { name, ...info });
    },
    clear: async (name) => alarms.delete(name),
    get: async (name) => alarms.get(name),
    onAlarm: { addListener: (fn) => (alarmListener = fn) },
  },
  sidePanel: { open: async () => {} },
};

/** The server's copy of each project, by id. `held` makes the next request wait. */
let server = new Map();
let held = null;

const reply = (body, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

globalThis.fetch = async (url, opts) => {
  const { pathname } = new URL(String(url), 'http://localhost');
  if (pathname.endsWith('/session.schema.json')) return reply(SCHEMA);
  if (held) {
    const { gate, reached } = held;
    held = null;
    reached();
    await gate;
  }
  const id = pathname.match(/^\/projects\/([^/]+)$/)?.[1];
  if (id && opts?.method === 'PUT') {
    server.set(decodeURIComponent(id), JSON.parse(opts.body));
    return reply({});
  }
  if (id) return server.has(id) ? reply(structuredClone(server.get(id))) : reply({}, 404);
  if (pathname === '/projects')
    return reply(
      [...server.values()].map((p) => ({
        project_id: p.project.project_id,
        name: p.project.name,
        last_modified: '2026-01-01T00:00:00.000Z',
      })),
    );
  return reply({});
};

// ─── Driving the worker ────────────────────────────────────────────────────────

/** Let promise chains run; untouched by mocked timers. */
const settle = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};

let starts = 0;
/** Start the worker module afresh over the storage as it stands. */
async function startWorker() {
  storageChangeListeners = [];
  connectListener = null;
  starts += 1;
  await import(`../../background/service-worker.js?start=${starts}`);
  await settle();
}

/** A panel message, from the panel document `documentId`. */
function ask(message, documentId = 'panel-a') {
  return new Promise((resolve) =>
    messageListener(message, { documentId, url: PANEL_URL }, resolve),
  );
}

/**
 * A side panel open in the browser: it connects its port to the worker now
 * (`connect: false` leaves that to `reconnect`) and reports its view with
 * `show`.
 */
function openPanel(documentId, { connect = true } = {}) {
  if (!openDocuments.includes(documentId)) openDocuments.push(documentId);
  let listeners = null;
  const panel = {
    reconnect() {
      listeners = { message: [], disconnect: [] };
      const port = {
        name: 'docent-panel',
        sender: { documentId, url: PANEL_URL },
        onMessage: { addListener: (fn) => listeners.message.push(fn) },
        onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
        postMessage() {},
      };
      connectListener(port);
      panel.port = port;
    },
    show(recording_id) {
      for (const fn of listeners.message) fn({ type: 'PANEL_VIEW', recording_id }, panel.port);
    },
    close() {
      openDocuments = openDocuments.filter((d) => d !== documentId);
      for (const fn of listeners?.disconnect ?? []) fn(panel.port);
    },
  };
  if (connect) panel.reconnect();
  return panel;
}

/** Hold the next request to the server until `release`; `reached` resolves when it arrives. */
function holdServer() {
  let release;
  let reached;
  const gate = new Promise((resolve) => (release = resolve));
  const arrived = new Promise((resolve) => (reached = resolve));
  held = { gate, reached };
  return { release, arrived };
}

/**
 * A project P with recording R, agreed with the server; capture off. A panel
 * made them, left them for the list and was closed.
 */
async function agreedRecording() {
  const setup = openPanel('setup-panel');
  const from = (message) => ask(message, 'setup-panel');
  await from({ type: 'PROJECT_CREATE', name: 'P' });
  const { projects } = await from({ type: 'PROJECTS_GET_ALL' });
  const project_id = projects.at(-1).project_id;
  const { recording } = await from({ type: 'RECORDING_CREATE', project_id, name: 'R' });
  const ids = { project_id, recording_id: recording.recording_id };
  await from({ type: 'RECORDING_STOP', ...ids });
  await from({ type: 'PROJECT_OPEN', project_id });
  setup.show(null);
  setup.close();
  assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false, 'pushed');
  assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false, 'pulled back');
  assert.ok(storageData[SYNC_STATE_KEY]?.baselines?.[project_id], 'agreed');
  return ids;
}

const renameOnServer = ({ project_id }, name = 'Renamed elsewhere') => {
  server.get(project_id).recordings[0].name = name;
};
const reviewed = ({ project_id, recording_id }) =>
  `${project_id}:${recording_id}` in (storageData[SYNC_STATE_KEY]?.reviews ?? {});
const localName = ({ project_id }) =>
  storageData.projects.find((p) => p.project_id === project_id)?.recordings[0]?.name;

beforeEach(async () => {
  storageData = {
    projects: [],
    pendingActions: [],
    pendingCount: 0,
    [SYNC_URL_KEY]: 'https://sync.test',
  };
  server = new Map();
  held = null;
  alarms = new Map();
  alarmCreates = [];
  openDocuments = [];
  contextQueries = 0;
  stalledWrite = null;
  await startWorker();
});

afterEach(() => mock.timers.reset());

// ─── Cases ─────────────────────────────────────────────────────────────────────

describe('a recording that holds pending actions (sync protocol SP-7)', () => {
  it('is locked while it holds them, though no panel shows it, and takes the change once they are discarded', async () => {
    const ids = await agreedRecording();
    // The person captured actions into R, paused and left it for the list:
    // the actions stay pending, and the worker that comes back after a stop
    // reads them from storage.
    storageData.activeProjectId = ids.project_id;
    storageData.activeRecordingId = ids.recording_id;
    storageData.pendingActions = [{ type: 'click' }];
    storageData.pendingCount = 1;
    await startWorker();
    const panel = openPanel('panel-a');
    panel.show(null);
    renameOnServer(ids);

    const { result } = await ask({ type: 'SYNC_RUN' });

    assert.equal(result.halted, false, 'the sync runs');
    assert.equal(localName(ids), 'R', 'the recording holding them is kept as it is');
    assert.equal(reviewed(ids), false, 'and its change is not offered');

    // Opening the recording discards them (extension guide, Pending actions);
    // the person then leaves it.
    await ask({ type: 'RECORDING_OPEN', ...ids }, 'panel-a');
    panel.show(null);
    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false);
    assert.ok(reviewed(ids), 'once discarded, the change is offered for review');
  });
});

describe('pending actions with no active recording', () => {
  it('lock nothing: opening a project ends the active recording, and the change is offered', async () => {
    const ids = await agreedRecording();
    storageData.activeProjectId = ids.project_id;
    storageData.activeRecordingId = ids.recording_id;
    storageData.pendingActions = [{ type: 'click' }];
    storageData.pendingCount = 1;
    await startWorker();
    const panel = openPanel('panel-a');
    panel.show(null);
    renameOnServer(ids);

    // Opening a project leaves no recording active and the buffer as it was.
    await ask({ type: 'PROJECT_OPEN', project_id: ids.project_id }, 'panel-a');
    assert.equal(storageData.pendingCount, 1, 'the actions are still pending');
    const commit = await ask({ type: 'STEP_COMMIT', project_id: ids.project_id }, 'panel-a');
    assert.equal(commit.ok, false, 'and no step can take them');

    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false);
    assert.ok(reviewed(ids), 'the recording that held them is no longer locked');
  });
});

describe('the browser the extension needs', () => {
  it('the manifest states Chrome 116, the first with chrome.runtime.getContexts, which the step uses', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'),
    );
    assert.equal(manifest.minimum_chrome_version, '116');
  });
});

describe('a step right after the worker starts', () => {
  it('locks a recording a panel shows, waiting for the panel to report its view again', async () => {
    const ids = await agreedRecording();
    openPanel('panel-a').show(ids.recording_id);
    // The browser stops the worker; the panel's port went with it.
    await startWorker();
    const panel = openPanel('panel-a', { connect: false });
    renameOnServer(ids);

    const run = ask({ type: 'SYNC_RUN' });
    let ended = false;
    run.then(() => (ended = true));
    await settle();
    assert.equal(ended, false, 'the step waits for the open panel');
    panel.reconnect();
    panel.show(ids.recording_id);
    const { result } = await run;

    assert.equal(result.halted, false);
    assert.equal(localName(ids), 'R', 'the recording the panel shows is kept');
    assert.equal(reviewed(ids), false, 'and its change is not offered');
  });

  it('halts the cycle with nothing written when an open panel does not report its view in time', async () => {
    const ids = await agreedRecording();
    openPanel('panel-b', { connect: false });
    renameOnServer(ids);
    const before = structuredClone(storageData[SYNC_STATE_KEY]);
    mock.timers.enable({ apis: ['setTimeout'] });

    const run = ask({ type: 'SYNC_RUN' });
    await settle();
    mock.timers.tick(STEP_BOUND_MS);
    const { result } = await run;

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
    assert.deepEqual(storageData[SYNC_STATE_KEY], before, 'the sync state is as it was');
    assert.equal(localName(ids), 'R');
    assert.ok(contextQueries > 0, 'the worker asked which panels are open');
  });
});

describe('a panel message that does not end', () => {
  it('halts the cycle within the step bound, and the panels are answered again', async () => {
    await agreedRecording();
    // A write the browser does not finish holds a panel message under way.
    let finish;
    stalledWrite = { key: 'projects', held: new Promise((resolve) => (finish = resolve)) };
    ask({ type: 'PROJECT_CREATE', name: 'Stuck' });
    await settle();
    mock.timers.enable({ apis: ['setTimeout'] });

    const run = ask({ type: 'SYNC_RUN' });
    await settle();
    mock.timers.tick(STEP_BOUND_MS);
    let result;
    run.then((r) => (result = r.result));
    await settle();

    try {
      assert.equal(result?.halted, true, 'the cycle ends');
      assert.equal(result.haltReason, 'internal-error');
      const answered = await ask({ type: 'PROJECTS_LIST' });
      assert.equal(answered.ok, true, 'a panel message is answered after the cycle');
    } finally {
      finish();
      await settle();
    }
  });
});

describe('a recording just opened', () => {
  it('counts as shown from the answer that opened it until its panel reports its view', async () => {
    const ids = await agreedRecording();
    const panel = openPanel('panel-a');
    panel.show(null);
    renameOnServer(ids);

    // The panel opened R; the step runs before its view report arrives.
    await ask({ type: 'RECORDING_OPEN', ...ids }, 'panel-a');
    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false);
    assert.equal(reviewed(ids), false, 'the recording just opened is locked');

    // The panel reports it left the recording.
    panel.show(null);
    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false);
    assert.ok(reviewed(ids), 'once the panel says it left, the change is offered');
  });
});

describe('the backstop alarm across a start', () => {
  it('a start keeps the alarm it finds, and sets one only where there is none', async () => {
    storageData[SYNC_STATE_KEY] = {
      settings: { autoSync: true, connectionTest: 'pass' },
    };
    alarms.set(AUTO_SYNC_ALARM, { name: AUTO_SYNC_ALARM, periodInMinutes: 1 });
    alarmCreates = [];

    await startWorker();
    assert.deepEqual(alarmCreates, [], 'the alarm the browser holds keeps its time');

    alarms.clear();
    await startWorker();
    assert.deepEqual(alarmCreates, [AUTO_SYNC_ALARM], 'a missing alarm is set');
    assert.equal(alarms.get(AUTO_SYNC_ALARM).periodInMinutes, 1);
    assert.equal(typeof alarmListener, 'function');
  });
});

describe('a decision while a cycle is held (sync protocol SP-19)', () => {
  it('a conflict resolved while the pull is held stays resolved', async () => {
    const ids = await agreedRecording();
    // Deleted here, changed on the server: a conflict.
    await ask({ type: 'RECORDING_DELETE', ...ids });
    renameOnServer(ids, 'Theirs');
    await ask({ type: 'SYNC_RUN' });
    const unitRef = `${ids.project_id}:${ids.recording_id}`;
    assert.ok(storageData[SYNC_STATE_KEY].conflicts?.[unitRef], 'a conflict');

    const { release, arrived } = holdServer();
    const run = ask({ type: 'SYNC_RUN' });
    await arrived;
    const decided = await ask({ type: 'SYNC_DECIDE', action: 'resolve', unitRef, side: 'local' });
    assert.equal(decided.applied, true);
    release();
    assert.equal((await run).result.halted, false);

    assert.equal(storageData[SYNC_STATE_KEY].conflicts?.[unitRef], undefined, 'stays resolved');
    assert.equal(localName(ids), undefined, 'the deletion kept here stands');
  });
});
