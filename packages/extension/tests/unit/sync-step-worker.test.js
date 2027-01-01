/**
 * sync-step-worker.test.js: what the service worker knows of the person's live
 * work at a sync cycle's reconcile step, also across a start of the worker.
 *
 * The browser stops an idle worker and starts it again for the next event, so
 * each case may start the worker module afresh (`startWorker`) over the storage
 * the previous one left: the listeners the fresh module registers replace the
 * old ones, as a new worker's do. A panel is a fake document, open as a side
 * panel or in a tab, that holds a port to the worker and reports the recording
 * its view shows (`openPanel`); `chrome.runtime.getContexts` lists the panels
 * open in the browser. The contexts and senders are shaped as Chrome 153 gives
 * them: a side panel's sender names no document, frame or tab. The sync server
 * is a map in this file.
 *
 * Covered: a recording that holds pending actions is locked while it holds
 * them, shown or not; a recording a panel shows is locked at a step right after
 * a start, before the panel's port is back; a panel that does not report its
 * view, or a panel message that does not end, halts the cycle within the
 * step's bound with nothing written, and the panels' messages are answered
 * again; a recording counts as shown from the answer that opened it until its
 * panel reports its view; a start keeps the backstop alarm it finds; a
 * conflict resolved while a cycle is held stays resolved; side panels and
 * panels in tabs are each found among the panels that reported; a cycle the
 * browser cuts off leaves a state the next cycle pushes from; only a page of
 * the extension's own reports a view or opens a recording for a panel, and a
 * port from a web page is cut off; a running
 * cycle keeps the worker busy; and a rename or a reorder made while a cycle's
 * pull or push is held reaches the server.
 *
 * Uses the Node.js built-in test runner.
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shownItemDigest } from '../../shared/conflict-resolution.js';
import { routeWorkflow } from '../../shared/sync-conflict-ui.js';
import { resolveActiveSteps } from '../../shared/lib/session.js';

const SYNC_STATE_KEY = 'docentSyncState';
const SYNC_URL_KEY = 'docentSyncUrl';
const AUTO_SYNC_ALARM = 'docent-auto-sync-backstop';
// The longest the worker waits, in the reconcile step, for the panels'
// messages to end and for each open panel to report its view.
const STEP_BOUND_MS = 5000;
// How often a running cycle calls an extension API, below the browser's
// 30-second idle bound for a worker.
const KEEP_BUSY_MS = 20000;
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
/**
 * The panels open in the browser: their document ids, each with where it is
 * open, `'side-panel'` or `'tab'`.
 */
let openDocuments = [];
let panelKinds = new Map();
let contextQueries = 0;
/** How often the worker called an extension API that only marks it busy. */
let platformInfoCalls = 0;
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
    getPlatformInfo: async () => {
      platformInfoCalls += 1;
      return { os: 'linux' };
    },
    getContexts: async () => {
      contextQueries += 1;
      return openDocuments.map((documentId, i) => contextOf(documentId, i));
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
  if (held && (!held.method || held.method === (opts?.method ?? 'GET'))) {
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

// ─── The clock ─────────────────────────────────────────────────────────────────

const realNow = Date.now;
/** The machine's clock, which a case may hold still. */
let machineNow = realNow;
/**
 * The earliest time `Date.now` gives. Each panel message moves it past the
 * message before (`ask`): a person's acts never share a millisecond, and two
 * versions of a step that do have no order (session format SF-8). The clock
 * stands still until the machine's has passed this time, so two versions that
 * one message writes still have no order.
 */
let earliestNow = 0;
let clock = null;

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

/**
 * What Chrome lists for an open panel (`chrome.runtime.getContexts`), as Chrome
 * 153 gives it: a side panel's context carries its document id but no tab or
 * window.
 */
function contextOf(documentId, i) {
  const common = {
    contextId: `context-${documentId}`,
    documentId,
    documentOrigin: 'chrome-extension://test-id',
    documentUrl: PANEL_URL,
    frameId: 0,
    incognito: false,
  };
  return panelKinds.get(documentId) === 'tab'
    ? { ...common, contextType: 'TAB', tabId: 100 + i, windowId: 1 }
    : { ...common, contextType: 'SIDE_PANEL', tabId: -1, windowId: -1 };
}

/**
 * The sender Chrome gives a message or a port from a panel document, as Chrome
 * 153 gives it: from a side panel only the extension's id, the url and the
 * origin, with no document id, frame or tab; from a panel open in a tab also
 * those.
 */
function senderOf(documentId) {
  const common = { id: 'test-id', url: PANEL_URL, origin: 'chrome-extension://test-id' };
  if (panelKinds.get(documentId) !== 'tab') return common;
  return {
    ...common,
    frameId: 0,
    documentId,
    documentLifecycle: 'active',
    tab: { id: 100 + openDocuments.indexOf(documentId), url: PANEL_URL, windowId: 1 },
  };
}

/** The messages a panel sends with the id it gave itself (`panel_id`). */
const NAMING_THE_PANEL = new Set(['RECORDING_OPEN', 'RECORDING_CREATE']);

/**
 * A panel message, from the panel document `documentId`, which also serves as
 * the id the panel gave itself.
 */
function ask(message, documentId = 'panel-a') {
  const sent = NAMING_THE_PANEL.has(message.type) ? { ...message, panel_id: documentId } : message;
  earliestNow = Date.now() + 1;
  return new Promise((resolve) => messageListener(sent, senderOf(documentId), resolve));
}

/**
 * A panel open in the browser, as a side panel or (`in: 'tab'`) in a tab: it
 * connects its port to the worker now (`connect: false` leaves that to
 * `reconnect`) and reports its view with `show`.
 */
function openPanel(documentId, { connect = true, in: where = 'side-panel' } = {}) {
  if (!openDocuments.includes(documentId)) openDocuments.push(documentId);
  panelKinds.set(documentId, where);
  let listeners = null;
  const panel = {
    reconnect() {
      listeners = { message: [], disconnect: [] };
      const port = {
        name: 'docent-panel',
        sender: senderOf(documentId),
        onMessage: { addListener: (fn) => listeners.message.push(fn) },
        onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
        postMessage() {},
        disconnect() {
          panel.cutOff = true;
        },
      };
      connectListener(port);
      panel.port = port;
    },
    show(recording_id) {
      for (const fn of listeners.message)
        fn({ type: 'PANEL_VIEW', recording_id, panel_id: documentId }, panel.port);
    },
    close() {
      openDocuments = openDocuments.filter((d) => d !== documentId);
      for (const fn of listeners?.disconnect ?? []) fn(panel.port);
    },
  };
  if (connect) panel.reconnect();
  return panel;
}

/**
 * The sender Chrome gives a content script's message or port in a web page:
 * the extension's own id, with the page's url and origin. `documentId: null`
 * leaves the document id out.
 */
function pageSender({ documentId = 'page-doc' } = {}) {
  return {
    id: 'test-id',
    url: 'https://example.test/form',
    origin: 'https://example.test',
    frameId: 0,
    tab: { id: 7, url: 'https://example.test/form', windowId: 1 },
    ...(documentId ? { documentId, documentLifecycle: 'active' } : {}),
  };
}

/**
 * A port named as a panel's, connected from a web page (`pageSender`); `report`
 * posts a view on it, naming the panel id given.
 */
function connectFromPage(options) {
  const listeners = { message: [], disconnect: [] };
  const port = {
    name: 'docent-panel',
    sender: pageSender(options),
    onMessage: { addListener: (fn) => listeners.message.push(fn) },
    onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
    postMessage() {},
    disconnected: false,
    disconnect() {
      port.disconnected = true;
    },
  };
  connectListener(port);
  return {
    port,
    report(recording_id, panel_id = 'page-panel') {
      for (const fn of listeners.message) fn({ type: 'PANEL_VIEW', recording_id, panel_id }, port);
    },
  };
}

/** A panel message sent from a web page (`pageSender`). */
const askFromPage = (message) =>
  new Promise((resolve) => messageListener(message, pageSender(), resolve));

/**
 * Hold the next request to the server, or the next with `method`, until
 * `release`; `reached` resolves when it arrives.
 */
function holdServer(method) {
  let release;
  let reached;
  const gate = new Promise((resolve) => (release = resolve));
  const arrived = new Promise((resolve) => (reached = resolve));
  held = { gate, reached, method };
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
  panelKinds = new Map();
  contextQueries = 0;
  platformInfoCalls = 0;
  stalledWrite = null;
  machineNow = realNow;
  earliestNow = 0;
  clock = mock.method(Date, 'now', () => Math.max(earliestNow, machineNow()));
  await startWorker();
});

afterEach(() => {
  mock.timers.reset();
  clock.mock.restore();
  // Each start of the worker installs its test handle on the global object;
  // the test that started it takes it away again.
  delete globalThis.__docentCaptureBookkeeping;
});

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

    // Opening the recording keeps them, and so does leaving it; clearing them
    // lets the change through.
    await ask({ type: 'RECORDING_OPEN', ...ids }, 'panel-a');
    panel.show(null);
    await ask({ type: 'SYNC_RUN' });
    assert.equal(reviewed(ids), false, 'opened and left, it holds them still');
    await ask({ type: 'RECORDING_CLEAR', ...ids }, 'panel-a');
    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false);
    assert.ok(reviewed(ids), 'once cleared, the change is offered for review');
  });

  it('is locked too while capture goes to no recording or another one, also after the worker starts again', async () => {
    const ids = await agreedRecording();
    storageData.activeProjectId = ids.project_id;
    storageData.activeRecordingId = ids.recording_id;
    storageData.pendingActions = [{ type: 'click' }];
    storageData.pendingCount = 1;
    await startWorker();
    const panel = openPanel('panel-a');
    panel.show(null);
    renameOnServer(ids);

    await ask({ type: 'PROJECT_CREATE', name: 'Another' }, 'panel-a');
    assert.equal(storageData.activeRecordingId, null);
    await ask({ type: 'SYNC_RUN' });
    assert.equal(reviewed(ids), false, 'the recording holding them is locked');
    panel.close();
    await startWorker();
    openPanel('panel-b').show(null);
    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false, 'the cycle runs');
    assert.equal(reviewed(ids), false, 'and still is once the worker has started again');
  });

  it('actions an earlier version left with no recording lock none', async () => {
    const ids = await agreedRecording();
    storageData.activeProjectId = ids.project_id;
    storageData.activeRecordingId = null;
    storageData.pendingActions = [{ type: 'click' }];
    storageData.pendingCount = 1;
    await startWorker();
    renameOnServer(ids);
    await ask({ type: 'PROJECT_CREATE', name: 'Another' });
    assert.deepEqual(storageData.waitingActions, { '': [{ type: 'click' }] });

    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false);
    assert.ok(reviewed(ids), 'the change is offered for review');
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

describe('panels open as a side panel or in a tab', () => {
  // Regression: #947 — with the extension's real side panel open, every sync
  // halted: Chrome gives a side panel's port no document id, so the step never
  // found the side panel among the panels that had reported their view.
  it('regression_947_a_sync_runs_with_a_side_panel_that_reported_its_view', async () => {
    const ids = await agreedRecording();
    openPanel('side').show(ids.recording_id);
    renameOnServer(ids);

    const { result } = await ask({ type: 'SYNC_RUN' }, 'side');

    assert.equal(result.halted, false);
    assert.equal(localName(ids), 'R', 'the recording the side panel shows is kept');
    assert.equal(reviewed(ids), false, 'and its change is not offered');
  });

  it('a sync runs with a side panel and a panel in a tab, each of which reported its view', async () => {
    const ids = await agreedRecording();
    openPanel('side').show(null);
    openPanel('tab', { in: 'tab' }).show(ids.recording_id);
    renameOnServer(ids);

    const { result } = await ask({ type: 'SYNC_RUN' }, 'side');

    assert.equal(result.halted, false);
    assert.equal(reviewed(ids), false, 'the recording the tab shows is locked');
  });

  it('the step waits for a second side panel that has not reported, and halts at its bound', async () => {
    await agreedRecording();
    openPanel('side-1').show(null);
    openPanel('side-2', { connect: false });
    const before = structuredClone(storageData[SYNC_STATE_KEY]);
    mock.timers.enable({ apis: ['setTimeout'] });

    const logged = mock.method(console, 'error', () => {});
    const run = ask({ type: 'SYNC_RUN' }, 'side-1');
    await settle();
    mock.timers.tick(STEP_BOUND_MS);
    const { result } = await run;
    logged.mock.restore();

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
    assert.deepEqual(storageData[SYNC_STATE_KEY], before, 'the sync state is as it was');
    const text = logged.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(text, /An open panel did not report its view/, 'the console names the stop');
  });

  it('a panel in a tab that reported does not stand for a side panel that has not', async () => {
    await agreedRecording();
    openPanel('tab', { in: 'tab' }).show(null);
    openPanel('side', { connect: false });
    mock.timers.enable({ apis: ['setTimeout'] });

    const run = ask({ type: 'SYNC_RUN' }, 'tab');
    await settle();
    mock.timers.tick(STEP_BOUND_MS);
    const { result } = await run;

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
  });

  it('a recording one side panel opens stays shown when a side panel in another window reports its view', async () => {
    const ids = await agreedRecording();
    const opener = openPanel('side-1');
    opener.show(null);
    const other = openPanel('side-2');
    other.show(null);
    renameOnServer(ids);

    await ask({ type: 'RECORDING_OPEN', ...ids }, 'side-1');
    other.show(null);
    assert.equal((await ask({ type: 'SYNC_RUN' }, 'side-2')).result.halted, false);
    assert.equal(reviewed(ids), false, 'the recording side-1 just opened is locked');

    opener.show(null);
    assert.equal((await ask({ type: 'SYNC_RUN' }, 'side-2')).result.halted, false);
    assert.ok(reviewed(ids), 'once side-1 says it left, the change is offered');
  });

  it('a side panel that reported does not stand for a panel in a tab that has not', async () => {
    await agreedRecording();
    openPanel('side').show(null);
    openPanel('tab', { in: 'tab', connect: false });
    mock.timers.enable({ apis: ['setTimeout'] });

    const run = ask({ type: 'SYNC_RUN' }, 'side');
    await settle();
    mock.timers.tick(STEP_BOUND_MS);
    const { result } = await run;

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
  });

  it('a recording a side panel opens counts as shown until that side panel reports its view', async () => {
    const ids = await agreedRecording();
    const panel = openPanel('side');
    panel.show(null);
    renameOnServer(ids);

    await ask({ type: 'RECORDING_OPEN', ...ids }, 'side');
    assert.equal((await ask({ type: 'SYNC_RUN' }, 'side')).result.halted, false);
    assert.equal(reviewed(ids), false, 'the recording just opened is locked');

    panel.show(null);
    assert.equal((await ask({ type: 'SYNC_RUN' }, 'side')).result.halted, false);
    assert.ok(reviewed(ids), 'once the side panel says it left, the change is offered');
  });
});

// A panel's port and the panel id a panel names are the extension's own pages'
// surface (extension runtime ERT-7): only such a page's view counts.
describe('who may report a view', () => {
  it("a side panel's port, whose sender names only the extension's id, url and origin, is kept", async () => {
    const ids = await agreedRecording();
    const panel = openPanel('side');
    panel.show(ids.recording_id);
    renameOnServer(ids);

    assert.equal(panel.cutOff, undefined, 'the port is kept');
    assert.equal((await ask({ type: 'SYNC_RUN' }, 'side')).result.halted, false);
    assert.equal(reviewed(ids), false, 'the recording the side panel shows is locked');
  });

  it('a port from a web page is cut off, and the view it reports locks nothing', async () => {
    const ids = await agreedRecording();
    const page = connectFromPage();
    page.report(ids.recording_id);
    renameOnServer(ids);

    assert.equal(page.port.disconnected, true, 'the port is cut off');
    assert.equal((await ask({ type: 'SYNC_RUN' })).result.halted, false);
    assert.ok(reviewed(ids), 'the change is offered');
  });

  it('a port from a web page that names no document does not stand for a side panel that has not reported', async () => {
    await agreedRecording();
    openPanel('side', { connect: false });
    connectFromPage({ documentId: null }).report(null);
    mock.timers.enable({ apis: ['setTimeout'] });

    const run = ask({ type: 'SYNC_RUN' }, 'side');
    await settle();
    mock.timers.tick(STEP_BOUND_MS);
    const { result } = await run;

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
  });

  it("a view from a web page naming a panel's id leaves the recording that panel opened shown", async () => {
    const ids = await agreedRecording();
    openPanel('side').show(null);
    renameOnServer(ids);
    await ask({ type: 'RECORDING_OPEN', ...ids }, 'side');

    const page = connectFromPage();
    page.report(null, 'side');

    assert.equal((await ask({ type: 'SYNC_RUN' }, 'side')).result.halted, false);
    assert.equal(reviewed(ids), false, 'the recording the side panel opened is locked');
  });

  it('a recording opened or made from a web page with a panel id is refused, and counts as shown for no panel', async () => {
    const ids = await agreedRecording();
    openPanel('side').show(null);
    renameOnServer(ids);

    const opened = await askFromPage({ type: 'RECORDING_OPEN', ...ids, panel_id: 'side' });
    const made = await askFromPage({
      type: 'RECORDING_CREATE',
      project_id: ids.project_id,
      name: 'From a page',
      panel_id: 'side',
    });

    assert.equal(opened.ok, false);
    assert.equal(made.ok, false);
    assert.equal((await ask({ type: 'SYNC_RUN' }, 'side')).result.halted, false);
    assert.ok(reviewed(ids), 'the change is offered');
  });
});

describe('a cycle the browser cuts off', () => {
  // The browser stops a worker it finds idle, also in the middle of a cycle:
  // the cycle's requests then never answer, and a new worker starts at the
  // next event. Whatever point the cycle had reached, the next full cycle
  // pushes the work made here. The cut cycle never ends, so its timer that
  // keeps the worker busy is a mocked one, gone with the case.
  beforeEach(() => mock.timers.enable({ apis: ['setInterval'] }));

  async function stepsCommittedThenCut(method) {
    const ids = await agreedRecording();
    const panel = openPanel('side');
    await ask({ type: 'RECORDING_OPEN', ...ids }, 'side');
    panel.show(ids.recording_id);
    storageData.pendingActions = [{ type: 'click', timestamp: 1 }];
    storageData.pendingCount = 1;
    const committed = await ask({ type: 'STEP_COMMIT', ...ids, narration: 'Added here' }, 'side');
    assert.equal(committed.ok, true, 'the step is committed');
    // The person leaves the recording for the list.
    panel.show(null);

    const cut = holdServer(method);
    ask({ type: 'SYNC_RUN' }, 'side');
    await cut.arrived;
    // The browser stops the worker; the cycle's request never answers.
    await startWorker();
    panel.reconnect();
    panel.show(null);
    return ids;
  }
  const serverNarrations = ({ project_id }) =>
    (server.get(project_id)?.recordings?.[0]?.steps ?? []).map((step) => step.narration);

  it(
    'steps committed while the pull of a cycle runs, which is then cut off, are pushed by the next cycle',
    { timeout: 8000 },
    async () => {
      const ids = await agreedRecording();
      const panel = openPanel('side');
      await ask({ type: 'RECORDING_OPEN', ...ids }, 'side');
      panel.show(ids.recording_id);
      const cut = holdServer('GET');
      ask({ type: 'SYNC_RUN' }, 'side');
      await cut.arrived;
      storageData.pendingActions = [{ type: 'click', timestamp: 1 }];
      storageData.pendingCount = 1;
      const committed = await ask({ type: 'STEP_COMMIT', ...ids, narration: 'Added here' }, 'side');
      assert.equal(committed.ok, true, 'the step is committed while the pull runs');
      await startWorker();
      panel.reconnect();
      panel.show(ids.recording_id);
      panel.show(null);

      const { result } = await ask({ type: 'SYNC_RUN' }, 'side');

      assert.equal(result.halted, false);
      assert.ok(serverNarrations(ids).includes('Added here'), 'the step reached the server');
    },
  );

  for (const [where, method] of [
    ['during the pull', 'GET'],
    ['during the push, after its state was saved', 'PUT'],
  ]) {
    it(
      `a cycle cut off ${where} leaves a state from which the next cycle pushes the step`,
      { timeout: 8000 },
      async () => {
        const ids = await stepsCommittedThenCut(method);

        const { result } = await ask({ type: 'SYNC_RUN' }, 'side');

        assert.equal(result.halted, false);
        assert.ok(serverNarrations(ids).includes('Added here'), 'the step reached the server');
      },
    );
  }
});

describe('a long cycle', () => {
  // Regression: #956 — an automatic cycle in the extension was cut off when it
  // took longer than about 30 seconds.
  // The browser stops a worker it finds idle for 30 seconds, and a request
  // under way does not count as activity, but a call of an extension API does.
  it('regression_956_keeps_the_worker_busy_while_the_cycle_runs_and_stops_once_it_ends', async () => {
    await agreedRecording();
    const slow = holdServer('GET');
    mock.timers.enable({ apis: ['setInterval'] });
    try {
      const run = ask({ type: 'SYNC_RUN' });
      await slow.arrived;
      mock.timers.tick(KEEP_BUSY_MS);
      await settle();
      assert.equal(platformInfoCalls, 1, 'an extension API is called within the idle bound');
      mock.timers.tick(KEEP_BUSY_MS);
      await settle();
      assert.equal(platformInfoCalls, 2, 'and again while the cycle still runs');

      slow.release();
      assert.equal((await run).result.halted, false);
      mock.timers.tick(KEEP_BUSY_MS * 3);
      await settle();
      assert.equal(platformInfoCalls, 2, 'no call once the cycle has ended');
    } finally {
      mock.timers.reset();
    }
  });
});

describe('a rename or a reorder while a sync runs (sync protocol SP-6, SP-10)', () => {
  /** The active steps' narrations of a stored recording, in order. */
  const activeNarrations = (recording) => {
    const latest = new Map();
    for (const step of recording?.steps ?? []) {
      const seen = latest.get(step.logical_id);
      if (!seen || step.uuid > seen.uuid) latest.set(step.logical_id, step);
    }
    return [...latest.values()]
      .filter((step) => !step.deleted)
      .sort((a, b) => a.step_number - b.step_number)
      .map((step) => step.narration);
  };
  const onServer = ({ project_id }) => {
    const held = server.get(project_id);
    return {
      project: held.project.name,
      recording: held.recordings[0].name,
      steps: activeNarrations(held.recordings[0]),
    };
  };
  const here = ({ project_id }) => {
    const project = storageData.projects.find((p) => p.project_id === project_id);
    return {
      project: project.name,
      recording: project.recordings[0].name,
      steps: activeNarrations(project.recordings[0]),
    };
  };

  /** Send `message` while the cycle's first request of `method` is held; the cycle's result. */
  async function whileHeld(method, message) {
    const slow = holdServer(method);
    const run = ask({ type: 'SYNC_RUN' });
    await slow.arrived;
    assert.equal((await ask(message)).ok, true, 'the change is answered');
    slow.release();
    return (await run).result;
  }

  /** R with steps s1 and s2, agreed with the server. */
  async function agreedTwoSteps() {
    const ids = await agreedRecording();
    await ask({ type: 'RECORDING_OPEN', ...ids });
    for (const narration of ['s1', 's2']) {
      // An action the schema accepts in full, so the pull reads the project back.
      storageData.pendingActions = [
        {
          type: 'navigate',
          timestamp: 1,
          capture_mode: 'dom',
          context_id: 1,
          url: 'https://example.com',
          nav_type: 'typed',
        },
      ];
      storageData.pendingCount = 1;
      assert.equal((await ask({ type: 'STEP_COMMIT', ...ids, narration })).ok, true);
    }
    await ask({ type: 'PROJECT_OPEN', project_id: ids.project_id });
    // The panel that opened R reports that it left it.
    openPanel('panel-a').show(null);
    await ask({ type: 'SYNC_RUN' });
    await ask({ type: 'SYNC_RUN' });
    assert.deepEqual(onServer(ids).steps, ['s1', 's2']);
    return ids;
  }
  const logicalIds = ({ project_id }) => {
    const recording = storageData.projects.find((p) => p.project_id === project_id).recordings[0];
    const latest = new Map();
    for (const step of recording.steps) latest.set(step.narration, step.logical_id);
    return latest;
  };

  for (const kind of ['project', 'recording']) {
    const rename = (ids, name) =>
      kind === 'project'
        ? { type: 'PROJECT_RENAME', project_id: ids.project_id, name }
        : { type: 'RECORDING_RENAME', ...ids, name };

    it(`a ${kind} renamed while the pull is held is sent by that cycle, and one renamed while the push is held by the next`, async () => {
      const ids = await agreedRecording();

      assert.equal((await whileHeld('GET', rename(ids, 'Two'))).halted, false);
      assert.equal(onServer(ids)[kind], 'Two', 'reconciled and sent in that cycle');

      await ask(rename(ids, 'Three'));
      assert.equal((await whileHeld('PUT', rename(ids, 'Four'))).halted, false);
      assert.equal(onServer(ids)[kind], 'Three', 'the push sent what the step read');
      assert.equal(here(ids)[kind], 'Four', 'the rename made meanwhile is kept');
      await ask({ type: 'SYNC_RUN' });
      assert.equal(onServer(ids)[kind], 'Four', 'and the next cycle sends it');
    });
  }

  const reorder = (ids, ...narrations) => ({
    type: 'STEPS_REORDER',
    ...ids,
    orderedLogicalIds: narrations.map((n) => logicalIds(ids).get(n)),
  });

  it('steps reordered while the pull is held are sent by that cycle, and while the push is held by the next', async () => {
    const ids = await agreedTwoSteps();

    assert.equal((await whileHeld('GET', reorder(ids, 's2', 's1'))).halted, false);
    assert.deepEqual(onServer(ids).steps, ['s2', 's1'], 'reconciled and sent in that cycle');

    await ask({ type: 'RECORDING_RENAME', ...ids, name: 'Changed' });
    assert.equal((await whileHeld('PUT', reorder(ids, 's1', 's2'))).halted, false);
    assert.deepEqual(onServer(ids).steps, ['s2', 's1'], 'the push sent what the step read');
    assert.deepEqual(here(ids).steps, ['s1', 's2'], 'the reorder made meanwhile is kept');
    await ask({ type: 'SYNC_RUN' });
    assert.deepEqual(onServer(ids).steps, ['s1', 's2'], 'and the next cycle sends it');
  });

  // Regression: #1255. On a fast run two reorders fell in one millisecond, and
  // the client could show the first. Here the machine's clock stands still, so
  // only `ask` keeps the reorders apart.
  // https://github.com/Arsarneq/docent/issues/1255
  it('regression_1255_panel_messages_never_share_a_millisecond', async () => {
    const ids = await agreedTwoSteps();
    const stopped = Date.now();
    machineNow = () => stopped;

    for (let i = 0; i < 6; i++) {
      const order = i % 2 ? ['s1', 's2'] : ['s2', 's1'];
      assert.equal((await ask(reorder(ids, ...order))).ok, true);
      assert.deepEqual(here(ids).steps, order);
    }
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

describe('a decision that deletes a recording', () => {
  it('deletes the captured actions waiting in it', async () => {
    const ids = await agreedRecording();
    // Changed here, deleted on the server: a conflict.
    await ask({ type: 'RECORDING_RENAME', ...ids, name: 'Mine' });
    server.get(ids.project_id).recordings = [];
    await ask({ type: 'SYNC_RUN' });
    const unitRef = `${ids.project_id}:${ids.recording_id}`;
    const conflict = storageData[SYNC_STATE_KEY].conflicts?.[unitRef];
    assert.ok(conflict, 'a conflict');
    storageData.waitingActions = { [ids.recording_id]: [{ type: 'click' }] };
    await startWorker();

    const decided = await ask({
      type: 'SYNC_DECIDE',
      action: 'resolve',
      unitRef,
      side: 'incoming',
      shown: shownItemDigest(conflict),
    });

    assert.equal(decided.applied, true);
    assert.equal(localName(ids), undefined, 'the recording is gone');
    assert.deepEqual(storageData.waitingActions, {}, 'and its actions with it');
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
    const shown = shownItemDigest(storageData[SYNC_STATE_KEY].conflicts[unitRef]);
    const decided = await ask({
      type: 'SYNC_DECIDE',
      action: 'resolve',
      unitRef,
      side: 'local',
      shown,
    });
    assert.equal(decided.applied, true);
    release();
    assert.equal((await run).result.halted, false);

    assert.equal(storageData[SYNC_STATE_KEY].conflicts?.[unitRef], undefined, 'stays resolved');
    assert.equal(localName(ids), undefined, 'the deletion kept here stands');
  });
});

// Regression: #1180. A review or a conflict waits while the person works on.
// A decision holds for the version here now, never for the one the sync found
// (sync protocol SP-16), and one taken on a view drawn before a later change
// here is not carried out.
describe('a decision after a later change here (sync protocol SP-16)', () => {
  const action = {
    type: 'navigate',
    timestamp: 1,
    capture_mode: 'dom',
    context_id: 1,
    url: 'https://example.com',
    nav_type: 'typed',
  };
  const recordingHere = ({ project_id }) =>
    storageData.projects.find((p) => p.project_id === project_id).recordings[0];
  /** As storage and messages carry it: no member whose value is undefined. */
  const asSent = (value) => JSON.parse(JSON.stringify(value));
  const syncState = () => storageData[SYNC_STATE_KEY];
  /** What a panel shows for the unit now, and the decision bound to it. */
  const shownNow = (unitRef) => {
    const { kind, item } = routeWorkflow(syncState(), unitRef, null, storageData.projects);
    return { kind, item, shown: item && shownItemDigest(item) };
  };

  async function commit(ids, narration, logical_id) {
    await ask({ type: 'RECORDING_OPEN', ...ids });
    storageData.pendingActions = [action];
    storageData.pendingCount = 1;
    const answer = await ask({ type: 'STEP_COMMIT', ...ids, narration, logical_id });
    assert.equal(answer.ok, true, answer.error);
    await ask({ type: 'PROJECT_OPEN', project_id: ids.project_id });
    openPanel('panel-a').show(null);
    return answer.step.logical_id;
  }

  const LATER = {
    'a step committed': (ids) => commit(ids, 'later'),
    'a step re-recorded': (ids, [s1]) => commit(ids, 's1 again', s1),
    'a step deleted': (ids, [s1]) => ask({ type: 'STEP_DELETE', ...ids, logical_id: s1 }),
    'the steps reordered': (ids, [s1, s2]) =>
      ask({ type: 'STEPS_REORDER', ...ids, orderedLogicalIds: [s2, s1] }),
    'a rename': (ids) => ask({ type: 'RECORDING_RENAME', ...ids, name: 'Mine later' }),
    'metadata saved': (ids) =>
      ask({ type: 'RECORDING_SET_METADATA', ...ids, metadata: { k: 'later' } }),
  };

  /** Two agreed steps, then a rename elsewhere, and one here for a conflict. */
  async function waiting(kind) {
    const ids = await agreedRecording();
    const steps = [await commit(ids, 's1'), await commit(ids, 's2')];
    await ask({ type: 'SYNC_RUN' });
    await ask({ type: 'SYNC_RUN' });
    if (kind === 'conflict') await ask({ type: 'RECORDING_RENAME', ...ids, name: 'Mine' });
    renameOnServer(ids, 'Theirs');
    await ask({ type: 'SYNC_RUN' });
    const unitRef = `${ids.project_id}:${ids.recording_id}`;
    assert.equal(shownNow(unitRef).kind, kind, `a ${kind} waits`);
    return { ids, steps, unitRef };
  }

  const active = (recording) =>
    resolveActiveSteps(recording).map(({ narration, logical_id }) => [narration, logical_id]);
  const plain = (recording) => ({
    name: recording.name,
    metadata: recording.metadata,
    steps: active(recording),
  });

  for (const [change, act] of Object.entries(LATER)) {
    for (const side of ['local', 'incoming']) {
      it(`${change} after the conflict was drawn: keeping the ${side} version changes nothing, and the conflict drawn again holds it`, async () => {
        const { ids, steps, unitRef } = await waiting('conflict');
        const { shown } = shownNow(unitRef);
        await act(ids, steps);
        const before = structuredClone(recordingHere(ids));

        const answer = await ask({ type: 'SYNC_DECIDE', action: 'resolve', unitRef, side, shown });

        assert.equal(answer.applied, false);
        assert.equal(answer.reason, 'stale');
        assert.deepEqual(recordingHere(ids), before, 'the recording is as it was');
        const again = shownNow(unitRef);
        assert.deepEqual(again.item.local, asSent(before), 'the view shows the version here now');

        const kept = await ask({
          type: 'SYNC_DECIDE',
          action: 'resolve',
          unitRef,
          side: 'local',
          shown: again.shown,
        });
        assert.equal(kept.applied, true);
        assert.deepEqual(plain(recordingHere(ids)), plain(before), 'keeping it keeps it whole');
      });
    }

    it(`${change} while a review waits: it is a conflict, and accepting it changes nothing`, async () => {
      const { ids, steps, unitRef } = await waiting('review');
      const { shown } = shownNow(unitRef);
      await act(ids, steps);
      const before = structuredClone(recordingHere(ids));

      const answer = await ask({ type: 'SYNC_DECIDE', action: 'accept', unitRef, shown });

      assert.equal(answer.applied, false);
      assert.equal(answer.kind, 'conflict');
      assert.deepEqual(recordingHere(ids), before, 'the recording is as it was');
      const again = shownNow(unitRef);
      assert.equal(again.kind, 'conflict');
      assert.deepEqual(again.item.local, asSent(before));
      const kept = await ask({
        type: 'SYNC_DECIDE',
        action: 'resolve',
        unitRef,
        side: 'local',
        shown: again.shown,
      });
      assert.equal(kept.applied, true);
      assert.deepEqual(plain(recordingHere(ids)), plain(before), 'keeping it keeps it whole');
    });
  }

  it('a review is not accepted when a sync brought another version than the one shown', async () => {
    const { ids, unitRef } = await waiting('review');
    const { shown } = shownNow(unitRef);
    renameOnServer(ids, 'Theirs again');
    await ask({ type: 'SYNC_RUN' });

    const answer = await ask({ type: 'SYNC_DECIDE', action: 'accept', unitRef, shown });

    assert.equal(answer.applied, false);
    assert.equal(answer.reason, 'stale');
    assert.equal(recordingHere(ids).name, 'R');
    assert.equal(shownNow(unitRef).item.incoming.name, 'Theirs again');
  });

  it('a recording deleted while its review waits comes back only by a choice in the conflict it now is', async () => {
    const { ids, unitRef } = await waiting('review');
    const { shown } = shownNow(unitRef);
    await ask({ type: 'RECORDING_DELETE', ...ids });

    const answer = await ask({ type: 'SYNC_DECIDE', action: 'accept', unitRef, shown });

    assert.equal(answer.applied, false);
    assert.equal(recordingHere(ids), undefined, 'the recording stays deleted');
    assert.equal(shownNow(unitRef).kind, 'conflict');
    assert.equal(shownNow(unitRef).item.local, null);
  });

  it('project metadata saved after the conflict was drawn is what keeping this version keeps', async () => {
    const ids = await agreedRecording();
    const set = (metadata) =>
      ask({ type: 'PROJECT_SET_METADATA', project_id: ids.project_id, metadata });
    await set({ k: 'mine' });
    server.get(ids.project_id).project.metadata = { k: 'theirs' };
    await ask({ type: 'SYNC_RUN' });
    const unitRef = ids.project_id;
    const { shown } = shownNow(unitRef);
    await set({ k: 'mine later' });
    const here = () => storageData.projects.find((p) => p.project_id === ids.project_id).metadata;
    const decide = (digest) =>
      ask({ type: 'SYNC_DECIDE', action: 'resolve', unitRef, side: 'local', shown: digest });

    assert.equal((await decide(shown)).reason, 'stale');
    assert.deepEqual(here(), { k: 'mine later' });
    assert.equal((await decide(shownNow(unitRef).shown)).applied, true);
    assert.deepEqual(here(), { k: 'mine later' });
  });

  it('a review declined, then a change here: the next sync makes it a conflict that holds the change', async () => {
    const { ids, steps, unitRef } = await waiting('review');
    const { shown } = shownNow(unitRef);
    const declined = await ask({ type: 'SYNC_DECIDE', action: 'decline', unitRef, shown });
    assert.equal(declined.applied, true);
    await ask({ type: 'SYNC_RUN' });
    assert.equal(shownNow(unitRef).kind, null, 'the declined version is not offered again');

    await LATER['a step committed'](ids, steps);
    await ask({ type: 'SYNC_RUN' });

    const { kind, item } = shownNow(unitRef);
    assert.equal(kind, 'conflict');
    assert.deepEqual(item.local, asSent(recordingHere(ids)));
  });

  it('a recording open in another panel and holding captured actions can be decided, and keeps them', async () => {
    const { ids, unitRef } = await waiting('conflict');
    await ask({ type: 'RECORDING_OPEN', ...ids }, 'panel-a');
    openPanel('panel-a').show(ids.recording_id);
    storageData.pendingActions = [action];
    storageData.pendingCount = 1;

    const answer = await ask(
      {
        type: 'SYNC_DECIDE',
        action: 'resolve',
        unitRef,
        side: 'incoming',
        shown: shownNow(unitRef).shown,
      },
      'panel-b',
    );

    assert.equal(answer.applied, true);
    assert.equal(recordingHere(ids).name, 'Theirs');
    assert.equal(storageData.pendingActions.length, 1, 'the captured action waits for its step');
  });

  it('a project deleted after its review was drawn stays deleted when that review is accepted, and the review then offers it whole', async () => {
    const ids = await agreedRecording();
    server.get(ids.project_id).project.name = 'Theirs';
    await ask({ type: 'SYNC_RUN' });
    const unitRef = ids.project_id;
    const accept = () =>
      ask({ type: 'SYNC_DECIDE', action: 'accept', unitRef, shown: shownNow(unitRef).shown });
    const { shown } = shownNow(unitRef);
    await ask({ type: 'PROJECT_DELETE', project_id: ids.project_id });

    const answer = await ask({ type: 'SYNC_DECIDE', action: 'accept', unitRef, shown });

    assert.equal(answer.applied, false);
    assert.equal(answer.reason, 'stale');
    assert.deepEqual(storageData.projects, [], 'the project stays deleted');
    assert.equal(shownNow(unitRef).kind, 'review');
    assert.equal((await accept()).applied, true, 'offered whole, it is added whole');
    assert.equal(storageData.projects[0].name, 'Theirs');
  });

  for (const kind of ['review', 'conflict']) {
    for (const side of ['local', 'incoming']) {
      it(`a step committed while a ${kind} waits, then the ${side} version kept: the next syncs leave both sides alike and nothing waiting`, async () => {
        const { ids, steps, unitRef } = await waiting(kind);
        await LATER['a step committed'](ids, steps);
        const { shown } = shownNow(unitRef);
        const kept = await ask({ type: 'SYNC_DECIDE', action: 'resolve', unitRef, side, shown });
        assert.equal(kept.applied, true);
        const after = plain(recordingHere(ids));
        assert.equal(
          after.steps.some(([narration]) => narration === 'later'),
          side === 'local',
        );

        await ask({ type: 'SYNC_RUN' });
        await ask({ type: 'SYNC_RUN' });

        assert.deepEqual(plain(recordingHere(ids)), after);
        assert.deepEqual(plain(server.get(ids.project_id).recordings[0]), after);
        assert.equal(shownNow(unitRef).kind, null, 'nothing waits');
      });
    }
  }

  for (const side of ['local', 'incoming']) {
    it(`a step committed while the server's deletion of the project waits is a conflict, and keeping the ${side} side holds on both`, async () => {
      const ids = await agreedRecording();
      server.delete(ids.project_id);
      await ask({ type: 'SYNC_RUN' });
      const unitRef = ids.project_id;
      assert.equal(shownNow(unitRef).kind, 'review');
      await commit(ids, 'later');
      const { kind, item, shown } = shownNow(unitRef);
      assert.equal(kind, 'conflict');
      assert.equal(item.incoming, null);

      const kept = await ask({ type: 'SYNC_DECIDE', action: 'resolve', unitRef, side, shown });
      assert.equal(kept.applied, true);
      await ask({ type: 'SYNC_RUN' });
      await ask({ type: 'SYNC_RUN' });

      const held = side === 'local' ? 1 : 0;
      assert.equal(storageData.projects.length, held);
      assert.equal(server.size, held);
      assert.equal(shownNow(unitRef).kind, null, 'nothing waits');
      if (held) assert.deepEqual(active(recordingHere(ids)).at(-1)[0], 'later');
    });
  }

  it('a version of a recording whose project was deleted here meanwhile is not kept, and the panel is told why', async () => {
    const { ids, unitRef } = await waiting('conflict');
    await ask({ type: 'PROJECT_DELETE', project_id: ids.project_id });
    const { shown } = shownNow(unitRef);

    const answer = await ask({
      type: 'SYNC_DECIDE',
      action: 'resolve',
      unitRef,
      side: 'incoming',
      shown,
    });

    assert.equal(answer.applied, false);
    assert.equal(answer.reason, 'apply-failed');
    assert.deepEqual(storageData.projects, [], 'the project stays deleted');
  });
});
