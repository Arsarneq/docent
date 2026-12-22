/**
 * Docent Desktop — Panel Entry Point
 *
 * Navigation:
 *   view-projects      → list of all projects
 *   view-new-project   → create project form
 *   view-project       → project detail (recording list)
 *   view-new-recording → create recording form
 *   view-recording     → active recording (recording + step list)
 *   view-rerecord      → re-record a single step
 *   view-history       → version history for a step
 *   view-step-detail   → read-only action list for a step
 *   view-settings      → theme + dispatch settings
 *   view-recording-selector → pick recording(s) to dispatch
 *   view-dispatch-confirm   → confirm before sending
 *   view-dispatch-result    → success / error after dispatch
 *
 * Unlike the Chrome extension, the desktop app manages session state
 * entirely in the frontend using the shared session model. Persistence
 * is handled via Tauri invoke("load_state") / invoke("save_state").
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): this panel assembles, exports, and dispatches .docent.json sessions; the per-platform schemas are authoritative for field semantics.

import {
  validateEndpointUrl,
  buildPayload,
  sendPayload,
  DispatchError,
} from '../shared/dispatch-core.js';
import {
  shouldDispatchButtonBeEnabled,
  getRecordingsWithActiveSteps,
  countActiveSteps,
  buildConfirmationValues,
} from '../shared/lib/send-gate.js';
import { createDispatchCooldown } from '../shared/dispatch-cooldown.js';
import { checkImportFile, importFailureMessage } from '../shared/lib/validate-import.js';
import { sync } from '../shared/sync-client.js';
import { saveSyncState, loadSyncState, getSettings, setSettings } from '../shared/sync-store.js';
import {
  testConnection,
  settingsFingerprint,
  connectionStatusLine,
  autoSyncHint,
  authDisablePatch,
} from '../shared/connection-test.js';
import { createAutoSyncHost } from './auto-sync-host.js';
import {
  loadSessionState,
  saveSessionState,
  loadProblemMessage,
  createSessionSyncStore,
} from './persistence.js';
import {
  UI_ACTIONS,
  deriveIndicators,
  getProjectRowIndicators,
  getRecordingIndicator,
  renderIndicatorBadge,
  renderProjectRowBadge,
  renderWorkflow,
  buildResolvedState,
  routeWorkflow,
  syncRemovedNotice,
  syncSettledNotice,
  syncHaltMessage,
  askToKeepSide,
  DISCARD_QUESTION_STALE,
} from '../shared/sync-conflict-ui.js';
import { acceptReview, declineReview, resolveConflict } from '../shared/conflict-resolution.js';
import { buildExport } from '../shared/lib/export-project.js';
import { buildImportedProject, parseImportText } from '../shared/lib/import-project.js';
import adapter, { commitWithCompleteness, stopWithCompleteness } from './adapter-tauri.js';
import {
  deleteProjectQuestionText,
  escapeHtml,
  movedOrder,
  movedStatusText,
  stepKeyAction,
  renderProjectList as renderProjectListHtml,
  renderRecordingList as renderRecordingListHtml,
  renderStepList as renderStepListHtml,
  renderStepDetail as renderStepDetailHtml,
} from '../shared/views/render.js';
import { metadataRowsFor, collectMetadata } from '../shared/views/metadata-editor.js';
import {
  createProject,
  createRecording,
  createStep,
  addStepRecord,
  resolveActiveSteps,
  deleteStep,
  reorderSteps,
  getStepHistory,
  findRecording,
  committedStepNumber,
} from '../shared/lib/session.js';
import { invoke } from './tauri-bridge.js';

// ─── Elements ─────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const views = {
  projects: $('view-projects'),
  newProject: $('view-new-project'),
  project: $('view-project'),
  newRecording: $('view-new-recording'),
  recording: $('view-recording'),
  rerecord: null, // re-record is now a state within the recording view
  history: $('view-history'),
  stepDetail: $('view-step-detail'),
  settings: $('view-settings'),
  recordingSelector: $('view-recording-selector'),
  dispatchConfirm: $('view-dispatch-confirm'),
  dispatchResult: $('view-dispatch-result'),
  syncWorkflow: $('view-sync-workflow'),
};

const breadcrumb = $('breadcrumb');
const bcProjects = $('bc-projects');
const bcProject = $('bc-project');
const bcRecording = $('bc-recording');
const bcSep1 = $('bc-sep-1');
const bcSep2 = $('bc-sep-2');

const recordingBadge = $('recording-badge');

// Projects list
const projectList = $('project-list');
const projectsEmpty = $('projects-empty');
const btnNewProject = $('btn-new-project');
const btnImportProject = $('btn-import-project');
const importFileInput = $('import-file-input');

// New project form
const newProjectName = $('new-project-name');
const btnNewProjectCreate = $('btn-new-project-create');
const btnNewProjectCancel = $('btn-new-project-cancel');

// Project detail
const projectTitle = $('project-title');
const recordingList = $('recording-list');
const recordingsEmpty = $('recordings-empty');
const btnNewRecording = $('btn-new-recording');
const btnExportProject = $('btn-export-project');
const btnDispatchProject = $('btn-dispatch-project');

// New recording form
const newRecordingName = $('new-recording-name');
const btnNewRecordingCreate = $('btn-new-recording-create');
const btnNewRecordingCancel = $('btn-new-recording-cancel');

// Recording view
const recordingTitle = $('recording-title');
const btnToggleRecording = $('btn-toggle-recording');
const narrationInput = $('narration-input');
const btnClearStep = $('btn-clear-step');
const btnCommitStep = $('btn-commit-step');
const stepListEl = $('step-list');
const stepCount = $('step-count');

// Re-record
const rerecordBanner = $('rerecord-banner');
const rerecordBannerText = $('rerecord-banner-text');
const btnRerecordCancel = $('btn-rerecord-cancel');

// History
const historyList = $('history-list');
const btnHistoryBack = $('btn-history-back');

// Step detail
const stepDetailList = $('step-detail-list');
const stepDetailTitle = $('step-detail-title');
const btnStepDetailBack = $('btn-step-detail-back');

// Pending action list (live during recording)
const pendingActionsSection = $('pending-actions-section');
const pendingActionList = $('pending-action-list');
const pendingActionCount = $('pending-action-count');

// Settings
const btnSettings = $('btn-settings');
const btnSettingsBack = $('btn-settings-back');
const themeRadios = document.querySelectorAll('input[name="theme"]');
const recordingModeRadios = document.querySelectorAll('input[name="recording-mode"]');

// Simple mode elements
const narrationModeBox = $('narration-mode-box');
const simpleModeBox = $('simple-mode-box');
const stepTypeRadios = document.querySelectorAll('input[name="step-type"]');
const expectGroup = $('expect-group');
const btnCommitStepSimple = $('btn-commit-step-simple');
const btnClearStepSimple = $('btn-clear-step-simple');

// Metadata elements
const projectMetadataList = $('project-metadata-list');
const btnAddProjectMetadata = $('btn-add-project-metadata');
const recordingMetadataList = $('recording-metadata-list');
const btnAddRecordingMetadata = $('btn-add-recording-metadata');

// Dispatch settings
const settingsEndpointUrl = $('settings-endpoint-url');
const settingsEndpointError = $('settings-endpoint-error');
const settingsApiKey = $('settings-api-key');
const btnSettingsDispatchSave = $('btn-settings-dispatch-save');

// Sync settings
const settingsSyncUrl = $('settings-sync-url');
const settingsSyncError = $('settings-sync-error');
const settingsSyncApiKey = $('settings-sync-api-key');
const btnSettingsSyncSave = $('btn-settings-sync-save');
const btnSync = $('btn-sync');

// Reconciliation-policy + Auto-Sync settings
const toggleAutoAcceptUpdates = $('toggle-auto-accept-updates');
const toggleAutoAcceptDeletions = $('toggle-auto-accept-deletions');
const btnTestConnection = $('btn-test-connection');
const settingsConnectionStatus = $('settings-connection-status');
const toggleAutoSync = $('toggle-auto-sync');
const settingsAutoSyncHint = $('settings-auto-sync-hint');
const settingsAutoSyncStatus = $('settings-auto-sync-status');

// Recording selector
const recordingSelectorList = $('recording-selector-list');
const btnSelectorCancel = $('btn-selector-cancel');

// Dispatch confirmation
const confirmEndpoint = $('confirm-endpoint');
const confirmRecordings = $('confirm-recordings');
const confirmSteps = $('confirm-steps');
const btnConfirmCancel = $('btn-confirm-cancel');
const btnConfirmSend = $('btn-confirm-send');

// Dispatch result
const resultTitle = $('result-title');
const resultMessage = $('result-message');
const btnResultBack = $('btn-result-back');

// Desktop-specific elements
const targetAppSelect = $('target-app-select');
const btnRefreshApps = $('btn-refresh-apps');
const selfCaptureToggle = $('self-capture-toggle');

// ─── State ────────────────────────────────────────────────────────────────────

/** @type {{ projects: Array, syncState?: Object, settings: Object }} */
let sessionState = {
  projects: [],
  settings: {
    endpointUrl: null,
    apiKey: null,
    theme: 'auto',
    selfCaptureExclusion: true,
    syncUrl: null,
    syncApiKey: null,
  },
};

let activeProject = null;
let activeRecording = null;
let activeSteps = [];
let isRecording = false;
let pendingCount = 0;
let commitInProgress = false;
// A stop of the capture waits for the capture's workers and can take seconds.
// While one runs, on its own or inside a commit, no second stop, commit or
// start is begun (closeInFlight), and the panel shows that it is working.
let stopsInFlight = 0;
// Whether the commit running began while recording, and whether Pause was
// pressed during it: the commit then leaves the capture stopped.
let commitWasRecording = false;
let pauseAfterCommit = false;
let rerecordLogicalId = null;
let previousRecordingView = null;
let dispatchSettings = { endpointUrl: null, apiKey: null };
let dispatchSelection = null;
const dispatchCooldown = createDispatchCooldown();
let cooldownTimer = null; // setInterval handle while the cooldown counts down
let syncSettings = { serverUrl: null, apiKey: null };
/** Whether a Connection_Test is running; the button stays disabled meanwhile. */
let connectionTestInFlight = false;
let isSyncing = false;
// The notice for a project the reconcile step took away while it was open,
// shown when the cycle ends (refreshViewAfterSync).
let removedWhileOpen = null;
let recordingMode = 'narration'; // 'narration' or 'simple'

// ─── Persistence ──────────────────────────────────────────────────────────────

// Set at startup when the session file could not be used (persistence.js,
// LoadProblem). While its `savingStopped` holds, the panel writes nothing, so
// the empty state it started with never replaces the file (application-shell
// §DSH-3); the backend refuses those saves as well.
let loadProblem = null;

async function loadState() {
  // The persisted shape and its defaults live once in persistence.js.
  ({ state: sessionState, problem: loadProblem } = await loadSessionState(invoke));
  dispatchSettings = {
    endpointUrl: sessionState.settings.endpointUrl,
    apiKey: sessionState.settings.apiKey,
  };
  syncSettings = {
    serverUrl: sessionState.settings.syncUrl ?? null,
    apiKey: sessionState.settings.syncApiKey ?? null,
  };
}

/**
 * Write the session state; rejects with the reason when the save fails. While
 * saving is stopped (application-shell DSH-3) it writes nothing and resolves.
 */
async function persistState() {
  if (loadProblem?.savingStopped) return;
  await saveSessionState(invoke, sessionState);
}

/** Write the session state; a save that fails is logged and reported as "Save failed:". */
async function saveState() {
  try {
    await persistState();
  } catch (err) {
    console.error('[Docent] Failed to save state:', err);
    alert(`Save failed: ${err.message}`);
  }
}

// ─── Conflict-handling state: SyncStore + LiveState adapters ────────────────────
//
// Graded sync conflict resolution lives entirely in packages/shared and is fed
// two platform-provided seams (see sync-types.js): a durable `SyncStore` and a
// synchronous `LiveState`. On desktop the store is backed by panel state that
// is persisted through the Tauri load_state/save_state blob, and the live state
// by the panel's in-memory recording flags, so the shared orchestrator and
// resolution workflow behave the same on both platforms.

/**
 * SyncStore adapter — durable read/write of the single
 * `SyncState` blob (baselines, snapshots, reviews, conflicts). It is persisted
 * as `sessionState.syncState`, so it rides the same Tauri `save_state` blob the
 * rest of the desktop state uses and survives application restarts. `load()`
 * hands out a copy of the persisted value (or `{}` when nothing is stored yet —
 * the shared `loadSyncState` normalizes that into a complete empty state), so a
 * cycle that stops leaves the session's sync state as it was; `save(state)`
 * stores it back into `sessionState` and flushes via `persistState()`, so a
 * failed write halts the cycle (sync-protocol SP-19).
 *
 * @type {import('../shared/sync-types.js').SyncStore}
 */
const syncStore = createSessionSyncStore(() => sessionState, persistState);

/**
 * The same sync state written through `saveState()`, for the panel's own
 * changes to it outside a cycle (the policy toggles, the Auto-Sync and
 * connection-test outcomes, a resolution): a failed write is logged and
 * reported, as for the panel's other session saves.
 *
 * @type {import('../shared/sync-types.js').SyncStore}
 */
const panelSyncStore = createSessionSyncStore(() => sessionState, saveState);

/**
 * LiveState adapter — synchronous answers about what the user is
 * doing right now, mapped from the desktop panel's existing live flags:
 *   - `isCaptureActive()`            ← `isRecording`. The desktop's `isRecording`
 *     flag tracks whether the Rust capture backend is running (toggled by
 *     start_capture/stop_capture); while true, sync halts entirely.
 *   - `getLockedRecordingIds()`      ← `activeRecording`. `activeRecording` is
 *     set from opening a recording until leaving it for the projects list, the
 *     project view or a new item's form (showView clears it there); a view
 *     opened over the recording keeps it. So it is exactly the Open_Recording
 *     — a Locked_Recording excluded from the inbound merge.
 *   - `recordingsWithPendingActions()` ← `pendingCount` + `activeRecording`.
 *     Uncommitted Pending Actions belong to the open recording, so a non-zero
 *     `pendingCount` marks that recording as holding Pending Actions; it is
 *     protected by the lock (it is the open recording) or, while capturing, the
 *     capture halt.
 *   - `readLocal()` / `adopt(projects)` ← `sessionState.projects`. The cycle's
 *     reconcile step reads the projects as they stand then and puts the merge
 *     in their place, with no await in between (sync-protocol SP-6). `adopt`
 *     also looks up again, in the adopted projects, the project the panel has
 *     open, so what the person does while the push runs lands in the projects
 *     kept. A project the merge took away is left there and then for the
 *     projects list, closing a resolution item open in it, and the person is
 *     told when the cycle ends; no recording of it is open, since an open
 *     recording holds its project (SP-7).
 *
 * @type {import('../shared/sync-types.js').LiveState}
 */
const liveState = {
  isCaptureActive() {
    return isRecording;
  },
  getLockedRecordingIds() {
    const ids = new Set();
    if (activeRecording && activeRecording.recording_id) {
      ids.add(activeRecording.recording_id);
    }
    return ids;
  },
  recordingsWithPendingActions() {
    const ids = new Set();
    if (pendingCount > 0 && activeRecording && activeRecording.recording_id) {
      ids.add(activeRecording.recording_id);
    }
    return ids;
  },
  readLocal() {
    return sessionState.projects;
  },
  adopt(projects) {
    sessionState.projects = projects;
    if (!activeProject) return;
    const project = projects.find((p) => p.project_id === activeProject.project_id);
    // The open recording is locked, so the merge keeps it as it is; the project
    // holding it, or the one open in the project view, can be a new copy.
    if (project) {
      activeProject = project;
      return;
    }
    removedWhileOpen = syncRemovedNotice('project', activeProject.name);
    activeProject = null;
    renderProjectsList();
    forgetOpenWorkflow();
  },
};

/**
 * The current durable {@link SyncState}, or `null` when nothing has been
 * persisted yet. Used by the render path to derive attention indicators and by
 * the resolution workflow to look up items. `deriveIndicators`/`renderWorkflow`
 * tolerate `null`, so callers need not normalize first.
 *
 * @returns {import('../shared/sync-types.js').SyncState | null}
 */
function getSyncState() {
  return sessionState.syncState ?? null;
}

// ─── Background Auto-Sync host ───
//
// Auto-Sync changes only *what triggers* a cycle: a ~60s backstop timer plus
// local data-event hooks, routed through the shared cooldown-debounced scheduler
// (sync-scheduler.js), invoke the SAME shared `sync()` with the SAME `syncStore`,
// `liveState`, schema, and validator the manual Sync button uses.
// The host lives in `auto-sync-host.js` (DOM-free) so the triggered cycle can run
// even when the window is closed/minimized — on desktop the Tauri webview is kept
// alive in that case (see src-tauri/src/lib.rs), so this JS host's timer and
// `sync()` invocation keep running headless. The host persists the
// resulting SyncState through `syncStore`, so the window — when next shown —
// derives attention indicators from it.

/** @type {ReturnType<typeof createAutoSyncHost> | null} The running host, or null when Auto-Sync is off. */
let autoSyncHost = null;

/**
 * The single data-event callback the running host registered. The panel
 * calls {@link notifyDataEvent} after a meaningful local data change (step
 * commit, recording close, project/recording create/delete); that forwards here,
 * which the shared scheduler coalesces with the backstop into at most one cycle
 * per cooldown window. `null` while Auto-Sync is off.
 *
 * @type {(() => void) | null}
 */
let autoSyncDataHook = null;

/**
 * Fire the Auto-Sync data-event trigger, if Auto-Sync is active. A no-op when
 * Auto-Sync is off, so call sites can invoke it unconditionally after a local
 * data mutation. The scheduler drops it while capture is active and coalesces a
 * burst into one cycle.
 *
 * @returns {void}
 */
function notifyDataEvent() {
  if (autoSyncDataHook) autoSyncDataHook();
}

/**
 * Read whether Auto-Sync is enabled from the persisted, normalized settings.
 * Tolerates a never-persisted state (defaults OFF).
 *
 * @returns {boolean}
 */
function isAutoSyncEnabled() {
  return getSettings(getSyncState() ?? {}).autoSync === true;
}

/**
 * Tell the Rust side whether to keep the webview alive when the window is closed.
 * While Auto-Sync is active the close request hides the window instead
 * of destroying the webview, so this host's timer + `sync()` keep running in the
 * background; while it is off the window closes (and quits) normally. Best-effort:
 * a missing command (older shell) is logged and ignored so the panel still works.
 *
 * @param {boolean} armed
 * @returns {Promise<void>}
 */
async function setBackgroundKeepAlive(armed) {
  try {
    await invoke('set_auto_sync_keepalive', { enabled: armed });
  } catch (err) {
    console.warn('[Docent] Failed to set Auto-Sync keep-alive:', err);
  }
}

/**
 * Start the background Auto-Sync host if it is not already running. Wires
 * the shared scheduler to the manual path's adapters and arms the webview
 * keep-alive so the cycle survives a closed/minimized window. Idempotent.
 *
 * @returns {void}
 */
function startAutoSyncHost() {
  if (autoSyncHost) return;
  if (!syncSettings.serverUrl) return; // enable rule requires an endpoint

  autoSyncHost = createAutoSyncHost({
    serverUrl: syncSettings.serverUrl,
    apiKey: syncSettings.apiKey,
    getProjects: () => sessionState.projects,
    getSchema: () => adapter.loadSchema(),
    getValidator: () => adapter.loadValidator(),
    store: syncStore,
    liveState,
    // The host hands us the scheduler-bound notify; keep it so data events can
    // fire it. Cleared when the host stops.
    onDataEvent: (notify) => {
      autoSyncDataHook = notify;
    },
    onCycleComplete: async () => {
      // What a sync that ends does to the view, on a background cycle too; it
      // also re-renders so background-recorded Review/Conflict indicators
      // surface when the window is shown. Cheap and idempotent.
      await refreshViewAfterSync();
      updateSyncButton();
      updateAutoSyncControls();
    },
    onAuthDisable: async () => {
      // a 401/403 disables Auto-Sync and flags Settings for a re-test
      // rather than retrying bad credentials on the interval. Persist the change
      // and tear the host down; the user re-tests + re-enables from Settings.
      await disableAutoSync({ invalidateTest: 'auth' });
    },
  });

  // start() registers the scheduler-bound notify through onDataEvent above, so
  // autoSyncDataHook is set by the time start() returns.
  autoSyncHost.start();
  setBackgroundKeepAlive(true);
  updateSyncButton();
  updateAutoSyncControls();
}

/**
 * Stop the background Auto-Sync host if running and disarm the webview
 * keep-alive. Idempotent. Does NOT change the persisted `autoSync`
 * setting — use {@link disableAutoSync} for that.
 *
 * @returns {void}
 */
function stopAutoSyncHost() {
  if (autoSyncHost) {
    autoSyncHost.stop();
    autoSyncHost = null;
  }
  autoSyncDataHook = null;
  setBackgroundKeepAlive(false);
  updateSyncButton();
  updateAutoSyncControls();
}

/**
 * Persist `autoSync: false` and tear the host down. Used by the auth-disable
 * path, by a settings change, and by an explicit user toggle-off.
 *
 * The optional `invalidateTest` says why the prior pass no longer applies, so
 * Settings demands a fresh pass before re-enabling:
 *   - `'auth'`     — a genuine 401/403 occurred; the failure replaces the pass
 *                    for the same settings (`authDisablePatch`), and Settings
 *                    shows the auth error.
 *   - `'untested'` — the endpoint/key changed, so the prior pass simply no longer
 *                    applies. This is NOT a failure, so it must NOT be labelled
 *                    `'auth'` (doing so wrongly shows "Authentication failed" after
 *                    a plain Save); the test reverts to the untested (`null`) state
 *                    and Settings prompts "Test the connection to enable Auto-sync."
 *   - `false`      — leave the Connection_Test untouched (e.g. a manual toggle-off).
 *
 * @param {object} [opts]
 * @param {('auth'|'untested'|false)} [opts.invalidateTest=false]
 * @returns {Promise<void>}
 */
async function disableAutoSync({ invalidateTest = false } = {}) {
  const state = (await loadSyncState(panelSyncStore)) ?? {};
  // An authentication failure is stored in place of the pass, for the settings
  // it was taken against (SP-23); a settings change leaves the result untested.
  const patch = invalidateTest === 'auth' ? authDisablePatch() : { autoSync: false };
  if (invalidateTest === 'untested') {
    patch.connectionTest = null;
    patch.testedSettingsFingerprint = null;
  }
  setSettings(state, patch);
  await saveSyncState(panelSyncStore, state);
  stopAutoSyncHost();
}

/**
 * Bring the host into agreement with the persisted `autoSync` setting and the
 * current endpoint: start it when Auto-Sync is enabled and an endpoint is
 * present, stop it otherwise. Safe to call on boot and after any
 * settings change.
 *
 * @returns {void}
 */
function syncAutoSyncHostState() {
  if (isAutoSyncEnabled() && syncSettings.serverUrl) {
    startAutoSyncHost();
  } else {
    stopAutoSyncHost();
  }
}

/**
 * What a sync that ends does to the view, for the Sync button and Auto-Sync
 * alike. The view stays and the list in view is re-rendered; an open
 * resolution item is redrawn from the new sync state, or closed with a notice
 * where the sync settled it. Where the reconcile step took away the project
 * the panel had open, the panel already shows the projects list, and the
 * person is told now. (The desktop's persist does not throw, so a cycle that
 * adopted its merge does not stop.)
 *
 * A recording the panel has open is never gone or replaced here: the cycle's
 * reconcile step locks it, and halts while capture runs (sync-protocol SP-7).
 *
 * @returns {Promise<void>}
 */
async function refreshViewAfterSync() {
  const removed = removedWhileOpen;
  removedWhileOpen = null;
  if (removed) alert(removed);
  if (activeProject && !views.project.classList.contains('hidden')) {
    renderProjectDetail();
  } else if (!views.projects.classList.contains('hidden')) {
    renderProjectsList();
  }
  refreshOpenWorkflow();
}

// ─── Pending actions tracking ─────────────────────────────────────────────────

adapter.onPendingCountChange((count) => {
  pendingCount = count;
  updateCommitButton();
});

// Live action list: render each action as it's captured
adapter.onActionEvent((action) => {
  showLiveAction(action);
});

// The capture hooks went silent while the person worked (DCP-22): a warning
// on the recording until it stops. Windows tells the app nothing of a removed
// hook, so this notice is the only sign.
const captureWarning = $('capture-warning');

adapter.onCaptureNotice((notice) => {
  if (notice.kind === 'hook_silent' && isRecording) captureWarning.classList.remove('hidden');
});

// The rows are a view of the pending actions. An action can arrive behind one
// made after it, and the adapter then places it in the pending list by its
// sequence id (#760), so only an action that is the newest pending one, with a
// row for each one before it, gets its row added last. Any other brings the
// whole list back to what is pending.
function showLiveAction(action) {
  pendingActionsSection.classList.remove('hidden');
  const rows = pendingActionList.children;
  const pending = adapter.getPendingActions();
  const row = (one, number) => renderStepDetailHtml([one], number)[0].trim();
  if (rows.length === pending.length - 1 && pending[pending.length - 1] === action) {
    const li = document.createElement('template');
    li.innerHTML = row(action, pending.length);
    pendingActionList.appendChild(li.content.firstChild);
  } else {
    pendingActionList.innerHTML = pending.map((one, i) => row(one, i + 1)).join('');
  }
  pendingActionCount.textContent = rows.length;
}

function clearLiveActionList() {
  pendingActionList.innerHTML = '';
  pendingActionCount.textContent = '0';
  pendingActionsSection.classList.add('hidden');
}

// ─── View management ─────────────────────────────────────────────────────────

// The control focus goes to when a view is shown and focus would otherwise be
// left on nothing or on a control in a view no longer shown (docent#987).
const VIEW_FOCUS = {
  projects: ['#btn-new-project'],
  newProject: ['#new-project-name'],
  project: ['#btn-new-recording'],
  newRecording: ['#new-recording-name'],
  recording: ['#narration-input', 'input[name="step-type"]:checked'],
  history: ['#btn-history-back'],
  stepDetail: ['#btn-step-detail-back'],
  settings: ['#btn-settings-back'],
};
const FOCUSABLE = 'button, input, select, textarea, [tabindex="0"]';
let shownViewKey = 'projects';

function isShown(el) {
  return !el.disabled && !el.closest('.hidden') && el.getClientRects().length > 0;
}

/**
 * Leave focus on a control the person can see in the view `viewKey`: focus
 * already on one stays; otherwise the view's own control takes it, or its first
 * control. Only while the panel has the keyboard, so a switch the person did
 * not make while working elsewhere moves nothing.
 */
function settleFocus(viewKey) {
  const view = views[viewKey];
  if (!view || !document.hasFocus()) return;
  const active = document.activeElement;
  if (active && active !== document.body && isShown(active)) return;
  for (const selector of [...(VIEW_FOCUS[viewKey] ?? []), FOCUSABLE]) {
    const target = [...view.querySelectorAll(selector)].find(isShown);
    if (target) {
      target.focus();
      return;
    }
  }
}

function showView(viewKey) {
  Object.values(views).forEach((v) => v && v.classList.add('hidden'));
  views[viewKey].classList.remove('hidden');
  // A resolution item is kept only while it is shown or Settings covers it.
  if (viewKey !== 'syncWorkflow' && viewKey !== 'settings') forgetOpenWorkflow();
  if (['projects', 'newProject', 'project', 'newRecording'].includes(viewKey)) {
    activeRecording = null;
    // A re-record belongs to the recording it was started in: leaving that
    // recording cancels it, as Cancel does, so the next recording's first
    // commit can never take the earlier step's logical id, nor the actions
    // captured for it.
    discardRerecord();
  }
  updateBreadcrumb(viewKey);
  // A redraw of the view already shown is not a switch: focus is left alone.
  const switched = viewKey !== shownViewKey;
  shownViewKey = viewKey;
  if (switched) settleFocus(viewKey);
}

function updateBreadcrumb(viewKey) {
  const showBc = !['projects', 'newProject', 'settings'].includes(viewKey);
  breadcrumb.classList.toggle('hidden', !showBc);

  bcSep1.classList.toggle('hidden', !activeProject);
  bcProject.classList.toggle('hidden', !activeProject);
  bcSep2.classList.toggle('hidden', !activeRecording || viewKey === 'project');
  bcRecording.classList.toggle('hidden', !activeRecording || viewKey === 'project');

  if (activeProject) bcProject.textContent = activeProject.name;
  if (activeRecording) bcRecording.textContent = activeRecording.name;
}

// ─── Breadcrumb navigation ────────────────────────────────────────────────────

/**
 * Stop capture on a breadcrumb's way out of the recording view. While a
 * re-record is active the stop waits for what it drains (DCP-2: those actions
 * arrive apart from the stop's result), so the discard that follows also
 * discards them.
 */
function closeInFlight() {
  return stopsInFlight > 0 || commitInProgress;
}

/**
 * Stop the capture: every stop the panel makes. `complete` waits for what the
 * stop drains (DCP-2), as a commit and a discard need.
 */
async function stopCapture(complete) {
  stopsInFlight += 1;
  updateRecordingUI();
  try {
    if (complete) await stopWithCompleteness();
    else await invoke('stop_capture');
  } finally {
    stopsInFlight -= 1;
    updateRecordingUI();
  }
}

async function stopCaptureToLeave() {
  if (!isRecording) return;
  if (rerecordLogicalId !== null) {
    await stopCapture(true);
  } else {
    await stopCapture(false);
  }
  isRecording = false;
}

bcProjects.addEventListener('click', async () => {
  if (closeInFlight()) return;
  const wasRecordingOpen = activeRecording !== null;
  await stopCaptureToLeave();
  activeProject = null;
  activeRecording = null;
  updateRecordingUI();
  renderProjectsList();
  if (wasRecordingOpen) notifyDataEvent(); // recording close
});

bcProject.addEventListener('click', async () => {
  if (closeInFlight()) return;
  const wasRecordingOpen = activeRecording !== null;
  await stopCaptureToLeave();
  activeRecording = null;
  updateRecordingUI();
  renderProjectDetail();
  showView('project');
  if (wasRecordingOpen) notifyDataEvent(); // recording close
});

// ─── Projects list ────────────────────────────────────────────────────────────

function renderProjectsList() {
  const projects = sessionState.projects.map((p) => ({
    ...p,
    recording_count: (p.recordings ?? []).length,
  }));

  projectList.innerHTML = '';
  projectsEmpty.classList.toggle('hidden', projects.length > 0);

  // Derive sync-state attention indicators once for the whole list.
  const indicators = deriveIndicators(getSyncState());

  const htmlItems = renderProjectListHtml(projects);
  projects.forEach((p, i) => {
    const wrapper = document.createElement('template');
    wrapper.innerHTML = htmlItems[i].trim();
    const li = wrapper.content.firstChild;
    li.querySelector('[data-action="open"]').addEventListener('click', () =>
      openProject(p.project_id),
    );
    li.querySelector('[data-action="delete"]').addEventListener('click', () =>
      deleteProject(p.project_id, p.name),
    );
    // Project-row attention badges: the project Unit's own badge
    // (opens its workflow) plus rolled-up recording-conflict /
    // recording-review badges (open the project), deduped to one of each.
    attachProjectRowBadges(li, getProjectRowIndicators(indicators, p.project_id));
    projectList.appendChild(li);
  });

  showView('projects');
}

function openProject(project_id) {
  activeProject = sessionState.projects.find((p) => p.project_id === project_id) ?? null;
  activeRecording = null;
  isRecording = false;
  updateRecordingUI();
  renderProjectDetail();
  showView('project');
}

async function deleteProject(project_id, name) {
  // Every confirm() here is awaited: the dialog plugin replaces window.confirm
  // with an async one, whose Promise is truthy whatever the user answered.
  if (!(await confirm(deleteProjectQuestionText(name)))) return;
  sessionState.projects = sessionState.projects.filter((p) => p.project_id !== project_id);
  await saveState();
  notifyDataEvent(); // project delete is a meaningful local data event
  if (activeProject?.project_id === project_id) {
    activeProject = null;
    activeRecording = null;
  }
  renderProjectsList();
}

// New project
btnNewProject.addEventListener('click', () => {
  newProjectName.value = '';
  showView('newProject');
});

btnNewProjectCancel.addEventListener('click', () => renderProjectsList());

btnNewProjectCreate.addEventListener('click', async () => {
  const name = newProjectName.value.trim() || 'Untitled Project';
  const project = createProject(name);
  sessionState.projects.push(project);
  await saveState();
  notifyDataEvent(); // project create is a meaningful local data event
  activeProject = project;
  activeRecording = null;
  renderProjectDetail();
  showView('project');
});

newProjectName.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  // The Enter is this field's alone: focus moves to the next view's control,
  // and the same key must not press that control too (docent#987).
  e.preventDefault();
  btnNewProjectCreate.click();
});

// Import project
const READ_FAILED = 'Could not read file — make sure it is a valid .docent.json';

btnImportProject.addEventListener('click', async () => {
  if (!adapter.hasNativeFileDialog) {
    importFileInput.click();
    return;
  }
  let exportData;
  try {
    const json = await invoke('import_file');
    if (!json) return; // user cancelled
    exportData = parseImportText(json);
  } catch {
    alert(READ_FAILED);
    return;
  }
  await handleImportData(exportData);
});

if (importFileInput) {
  importFileInput.addEventListener('change', async () => {
    const file = importFileInput.files[0];
    if (!file) return;
    importFileInput.value = '';
    let exportData;
    try {
      exportData = parseImportText(await file.text());
    } catch {
      alert(READ_FAILED);
      return;
    }
    await handleImportData(exportData);
  });
}

async function handleImportData(exportData) {
  // Import acceptance (session-format SF-13) before persisting. Reject-but-log.
  const [validator, schema] = await Promise.all([adapter.loadValidator(), adapter.loadSchema()]);
  const { accepted, reasons, warnings } = checkImportFile(exportData, { validator, schema });
  for (const warning of warnings) console.warn(`[Docent] Import check degraded: ${warning}`);
  if (!accepted) {
    console.warn('[Docent] Import rejected:', reasons);
    alert(importFailureMessage(reasons));
    return;
  }

  let newProject;
  try {
    newProject = buildImportedProject(sessionState.projects, exportData);
  } catch (err) {
    alert(`Import failed: ${err.message}`);
    return;
  }

  sessionState.projects.push(newProject);
  await saveState();
  renderProjectsList();
}

// ─── Project detail ───────────────────────────────────────────────────────────

function renderProjectDetail() {
  projectTitle.textContent = activeProject.name;
  projectTitle.title = 'Click or press Enter to rename';
  projectTitle.style.cursor = 'pointer';
  recordingList.innerHTML = '';

  // Render project metadata
  renderMetadataList(projectMetadataList, activeProject.metadata);

  const recordings = activeProject.recordings ?? [];
  recordingsEmpty.classList.toggle('hidden', recordings.length > 0);

  // Derive recording-level attention indicators for this project.
  const indicators = deriveIndicators(getSyncState());

  const htmlItems = renderRecordingListHtml(recordings);
  recordings.forEach((r, i) => {
    const wrapper = document.createElement('template');
    wrapper.innerHTML = htmlItems[i].trim();
    const li = wrapper.content.firstChild;
    li.querySelector('[data-action="open"]').addEventListener('click', () =>
      openRecording(r.recording_id),
    );
    li.querySelector('[data-action="delete"]').addEventListener('click', () =>
      deleteRecording(r.recording_id, r.name),
    );
    // Recording-level attention badge: always shown when the recording needs
    // attention; activating it opens the workflow for that Unit.
    attachAttentionBadge(
      li,
      getRecordingIndicator(indicators, activeProject.project_id, r.recording_id),
    );
    recordingList.appendChild(li);
  });
  updateDispatchButton();
}

// Inline rename for project title
async function renameProject() {
  const current = activeProject.name;
  const next = prompt('Rename project:', current);
  if (!next || next.trim() === current) return;
  activeProject.name = next.trim();
  await saveState();
  renderProjectDetail();
  updateBreadcrumb('project');
}

projectTitle.addEventListener('click', renameProject);
projectTitle.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  renameProject();
});

// New recording
btnNewRecording.addEventListener('click', () => {
  newRecordingName.value = '';
  showView('newRecording');
});

btnNewRecordingCancel.addEventListener('click', () => showView('project'));

btnNewRecordingCreate.addEventListener('click', async () => {
  if (closeInFlight()) return;
  const name = newRecordingName.value.trim() || 'Untitled Recording';
  // Waited for (DCP-2: what a stop drains arrives apart from its result), so
  // the discard below takes it too and none of it lands in the new recording.
  if (isRecording) {
    await stopCapture(true);
    isRecording = false;
  }
  const recording = createRecording(activeProject, name);
  await saveState();
  notifyDataEvent(); // recording create is a meaningful local data event
  activeRecording = recording;
  activeSteps = [];
  isRecording = true;
  adapter.clearPendingActions();
  await startPlainCapture();
  enterRecordingView();
});

newRecordingName.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  // The Enter is this field's alone: focus moves to the next view's control,
  // and the same key must not press that control too (docent#987).
  e.preventDefault();
  btnNewRecordingCreate.click();
});

function openRecording(recording_id) {
  const recording = findRecording(activeProject, recording_id);
  if (!recording) return;
  activeRecording = recording;
  activeSteps = resolveActiveSteps(recording);
  isRecording = false;
  // Actions pending when a recording opens belong to no step of it: opening
  // discards them, as creating a recording does.
  adapter.clearPendingActions();
  enterRecordingView();
}

async function deleteRecording(recording_id, name) {
  if (closeInFlight()) return;
  if (!(await confirm(`Delete recording "${name}"? This cannot be undone.`))) return;
  if (isRecording) {
    await stopCapture(false);
    isRecording = false;
  }
  activeProject.recordings = activeProject.recordings.filter(
    (r) => r.recording_id !== recording_id,
  );
  await saveState();
  notifyDataEvent(); // recording delete is a meaningful local data event
  activeRecording = null;
  updateRecordingUI();
  renderProjectDetail();
  showView('project');
}

// Export project
btnExportProject.addEventListener('click', async () => {
  // Stamp the export with docent_format via the shared builder; the composed
  // schema (loaded by the adapter) is the single source of truth for the stamp.
  const schema = await adapter.loadSchema();
  const exportData = buildExport(activeProject, schema);

  if (adapter.hasNativeFileDialog) {
    try {
      const defaultName = `${activeProject.name.replace(/\s+/g, '_')}_${Date.now()}.docent.json`;
      await invoke('export_file', { data: JSON.stringify(exportData, null, 2), defaultName });
    } catch (err) {
      alert(`Export failed: ${err.message || err}`);
    }
  } else {
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeProject.name.replace(/\s+/g, '_')}_${Date.now()}.docent.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
});

// Dispatch project
btnDispatchProject.addEventListener('click', () => openDispatchFlow());

function openDispatchFlow() {
  // The recordings with active steps, each annotated with them (shared send-gate.js).
  const recordingsWithSteps = getRecordingsWithActiveSteps(activeProject);

  if (recordingsWithSteps.length === 0) return;

  if (recordingsWithSteps.length === 1) {
    showConfirmation(recordingsWithSteps);
    return;
  }

  // Multiple recordings — show selector
  recordingSelectorList.innerHTML = '';

  const allLi = document.createElement('li');
  allLi.className = 'card-item';
  const totalSteps = countActiveSteps(recordingsWithSteps);
  allLi.innerHTML = `
    <div class="card-item-main">
      <span class="card-item-name">Send all recordings</span>
      <span class="card-item-meta">${recordingsWithSteps.length} recordings · ${totalSteps} steps</span>
    </div>
    <div class="card-item-actions">
      <button class="btn btn--primary btn--sm">Send all</button>
    </div>
  `;
  allLi.querySelector('button').addEventListener('click', () => {
    showConfirmation(recordingsWithSteps);
  });
  recordingSelectorList.appendChild(allLi);

  recordingsWithSteps.forEach((r) => {
    const li = document.createElement('li');
    li.className = 'card-item';
    li.innerHTML = `
      <div class="card-item-main">
        <span class="card-item-name">${escapeHtml(r.name)}</span>
        <span class="card-item-meta">${r.activeSteps.length} step${r.activeSteps.length !== 1 ? 's' : ''}</span>
      </div>
      <div class="card-item-actions">
        <button class="btn btn--ghost btn--sm">Select</button>
      </div>
    `;
    li.querySelector('button').addEventListener('click', () => {
      showConfirmation([r]);
    });
    recordingSelectorList.appendChild(li);
  });

  showView('recordingSelector');
}

function showConfirmation(recordings) {
  const values = buildConfirmationValues(dispatchSettings, recordings);
  dispatchSelection = { recordings, totalSteps: values.totalSteps };
  confirmEndpoint.textContent = values.endpoint;
  confirmRecordings.textContent = values.recordings;
  confirmSteps.textContent = values.steps;
  showView('dispatchConfirm');
}

btnSelectorCancel.addEventListener('click', () => showView('project'));
btnConfirmCancel.addEventListener('click', () => showView('project'));

btnConfirmSend.addEventListener('click', async () => {
  if (!dispatchSelection) return;
  btnConfirmSend.disabled = true;
  btnDispatchProject.disabled = true;
  try {
    const guidance = await adapter.loadReadingGuidance();
    const schema = await adapter.loadSchema();
    const payload = buildPayload(activeProject, dispatchSelection.recordings, guidance, schema);
    await sendPayload(dispatchSettings.endpointUrl, dispatchSettings.apiKey, payload);
    dispatchCooldown.markSent();
    resultTitle.textContent = 'Sent';
    resultMessage.textContent = `Successfully dispatched ${dispatchSelection.totalSteps} step${dispatchSelection.totalSteps !== 1 ? 's' : ''} to ${dispatchSettings.endpointUrl}.`;
    showView('dispatchResult');
  } catch (err) {
    resultTitle.textContent = 'Error';
    if (err instanceof DispatchError && err.status !== null) {
      resultMessage.textContent = `Dispatch failed with HTTP ${err.status}: ${err.message}`;
    } else {
      resultMessage.textContent = err.message || 'An unknown error occurred.';
    }
    showView('dispatchResult');
  } finally {
    btnConfirmSend.disabled = false;
    updateDispatchButton();
  }
});

btnResultBack.addEventListener('click', () => showView('project'));

// ─── Recording view ───────────────────────────────────────────────────────────

function enterRecordingView() {
  // A second guard beside showView's: a re-record never carries into the
  // recording being entered.
  discardRerecord();
  recordingTitle.textContent = activeRecording.name;
  recordingTitle.title = 'Click or press Enter to rename';
  recordingTitle.style.cursor = 'pointer';
  narrationInput.value = '';
  clearLiveActionList();
  pendingCount = adapter.getPendingActions().length;
  updateCommitButton();
  // Apply current recording mode visibility
  applyRecordingMode(recordingMode);
  // Render recording metadata
  renderMetadataList(recordingMetadataList, activeRecording.metadata);
  updateRecordingUI();
  renderStepList();
  showView('recording');
}

const SVG_PAUSE = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/><rect x="11.5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/></svg>`;
const SVG_RESUME = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 4l10 6-10 6V4z" fill="currentColor"/></svg>`;
const SVG_REC_DOT = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="10" cy="10" r="5" fill="currentColor"/></svg>`;

function setBusy(button, busy) {
  if (busy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

function updateRecordingUI() {
  // A stop running outside a commit, or a Pause pressed during a commit.
  const pausing = pauseAfterCommit || (stopsInFlight > 0 && !commitInProgress);
  btnToggleRecording.disabled = pausing;
  setBusy(btnToggleRecording, pausing);
  setBusy(btnCommitStep, commitInProgress);
  setBusy(btnCommitStepSimple, commitInProgress);
  updateCommitButton();
  if (!isRecording) captureWarning.classList.add('hidden');
  if (pausing) {
    recordingBadge.textContent = 'Pausing…';
    recordingBadge.className = 'badge badge--idle';
  } else if (isRecording) {
    recordingBadge.innerHTML = `${SVG_REC_DOT} Recording`;
    recordingBadge.className = 'badge badge--recording';
    btnToggleRecording.innerHTML = `${SVG_PAUSE} <span class="btn-label">Pause</span>`;
  } else if (activeRecording) {
    recordingBadge.textContent = 'Paused';
    recordingBadge.className = 'badge badge--idle';
    btnToggleRecording.innerHTML = `${SVG_RESUME} <span class="btn-label">Resume</span>`;
  } else {
    recordingBadge.textContent = 'Idle';
    recordingBadge.className = 'badge badge--idle';
  }
}

// Inline rename for recording title
async function renameRecording() {
  const current = activeRecording.name;
  const next = prompt('Rename recording:', current);
  if (!next || next.trim() === current) return;
  activeRecording.name = next.trim();
  await saveState();
  recordingTitle.textContent = next.trim();
  updateBreadcrumb('recording');
}

recordingTitle.addEventListener('click', renameRecording);
recordingTitle.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  renameRecording();
});

btnToggleRecording.addEventListener('click', async () => {
  if (commitInProgress) {
    // Pause pressed while a commit is stopping the capture: the capture is
    // already stopping, and the commit leaves it stopped.
    if (commitWasRecording && !pauseAfterCommit) {
      pauseAfterCommit = true;
      updateRecordingUI();
    }
    return;
  }
  if (closeInFlight()) return;
  if (isRecording) {
    await stopCapture(false);
    isRecording = false;
  } else if (rerecordLogicalId !== null) {
    await startCapture();
    isRecording = true;
  } else {
    await startPlainCapture();
    isRecording = true;
  }
  updateRecordingUI();
});

// ─── Step narration ───────────────────────────────────────────────────────────

narrationInput.addEventListener('input', () => updateCommitButton());

function updateCommitButton() {
  // Narration mode: need text + pending actions
  // Neither while a stop runs outside a commit.
  const stopping = stopsInFlight > 0 && !commitInProgress;
  btnCommitStep.disabled =
    stopping || narrationInput.value.trim().length === 0 || pendingCount === 0;
  // Simple mode: only need pending actions (no text required)
  btnCommitStepSimple.disabled = stopping || pendingCount === 0;
}

btnCommitStep.addEventListener('click', () =>
  commitStep(narrationInput, 'typed', rerecordLogicalId),
);

btnClearStep.addEventListener('click', async () => {
  if (!(await confirm('Clear all recorded actions for this step?'))) return;
  await clearStep();
});

/**
 * Discard the step's pending actions. A running capture is stopped first and
 * waited for (DCP-2: what its stop drains arrives apart from the stop's
 * result), so the discard also takes what it drains, then started again: the
 * new capture is told the recording's actions without the discarded ones, so
 * a window introduced only by them is introduced again before its next action
 * (DCP-20, docent#1125).
 */
async function clearStep() {
  if (closeInFlight()) return;
  const wasRecording = isRecording;
  if (wasRecording) {
    await stopCapture(true);
    isRecording = false;
  }
  adapter.clearPendingActions();
  pendingCount = 0;
  updateCommitButton();
  clearLiveActionList();
  try {
    if (wasRecording) {
      // A re-record's capture measures no timings; the hold it set stays.
      if (rerecordLogicalId !== null) await startCapture();
      else await startPlainCapture();
      isRecording = true;
    }
  } finally {
    updateRecordingUI();
  }
}

// ─── Simple mode handlers ─────────────────────────────────────────────────────

stepTypeRadios.forEach((radio) => {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    expectGroup.classList.toggle('hidden', radio.value !== 'validation');
  });
});

btnCommitStepSimple.addEventListener('click', () => commitStepSimple(rerecordLogicalId));

btnClearStepSimple.addEventListener('click', async () => {
  if (!(await confirm('Clear all recorded actions for this step?'))) return;
  await clearStep();
});

async function commitStepSimple(logicalId) {
  if (closeInFlight()) return;
  commitInProgress = true;
  commitWasRecording = isRecording;
  updateRecordingUI();
  try {
    const stepType = document.querySelector('input[name="step-type"]:checked')?.value ?? 'action';
    const expect =
      stepType === 'validation'
        ? (document.querySelector('input[name="step-expect"]:checked')?.value ?? 'present')
        : undefined;

    const wasRecording = isRecording;

    if (isRecording) {
      // Stop capture and run the fused in-order flush barrier in one call, so
      // every action drained on stop is inserted before we collect this step
      // (docent#298; desktop capture-principles DCP-2 owns the guarantee).
      await stopCapture(true);
      isRecording = false;
    } else {
      // Not recording — nothing is in flight; just normalise the pending list.
      await commitWithCompleteness();
    }

    const actions = adapter.getPendingActions();
    const nextStepNumber = committedStepNumber(activeSteps, logicalId);

    const stepData = {
      step_type: stepType,
      step_number: nextStepNumber,
      actions: [...actions],
      logical_id: logicalId ?? undefined,
    };
    if (expect) stepData.expect = expect;

    const step = createStep(stepData);

    addStepRecord(activeRecording, step);
    adapter.clearPendingActions();
    pendingCount = 0;

    activeSteps = resolveActiveSteps(activeRecording);
    await saveState();
    notifyDataEvent(); // step commit is a meaningful local data event

    clearLiveActionList();
    renderStepList();

    // The commit replaced the re-recorded step: the re-record is over.
    endRerecord();
    focusNextStepStart(btnCommitStepSimple);

    if (wasRecording && !pauseAfterCommit) {
      await startPlainCapture();
      isRecording = true;
    }
  } finally {
    commitInProgress = false;
    commitWasRecording = false;
    pauseAfterCommit = false;
    updateRecordingUI();
    updateCommitButton();
  }
}

// ─── Recording mode ───────────────────────────────────────────────────────────

function applyRecordingMode(mode) {
  recordingMode = mode;
  narrationModeBox.classList.toggle('hidden', mode !== 'narration');
  simpleModeBox.classList.toggle('hidden', mode !== 'simple');
}

function loadRecordingMode() {
  const mode = sessionState.settings.recordingMode ?? 'narration';
  recordingMode = mode;
  applyRecordingMode(mode);
  recordingModeRadios.forEach((r) => {
    r.checked = r.value === mode;
  });
}

recordingModeRadios.forEach((radio) => {
  radio.addEventListener('change', async () => {
    if (!radio.checked) return;
    applyRecordingMode(radio.value);
    sessionState.settings.recordingMode = radio.value;
    await saveState();
  });
});

/**
 * After a step commit from Done this step, put focus where the next step
 * starts: the description box, or the step type in simple mode (docent#973).
 * The commit disables the button that had focus, which left focus nowhere.
 * Focus the person moved elsewhere while the commit ran stays where it is.
 */
function focusNextStepStart(commitButton) {
  const active = document.activeElement;
  if (active && active !== document.body && active !== commitButton) return;
  if (recordingMode === 'simple') {
    document.querySelector('input[name="step-type"]:checked')?.focus();
  } else {
    narrationInput.focus();
  }
}

async function commitStep(inputEl, source, logicalId) {
  if (closeInFlight()) return;
  commitInProgress = true;
  commitWasRecording = isRecording;
  updateRecordingUI();
  try {
    const narration = inputEl.value.trim();
    if (!narration) return;

    const wasRecording = isRecording;

    if (isRecording) {
      // Stop capture and run the fused in-order flush barrier in one call, so
      // every action drained on stop is inserted before we collect this step
      // (docent#298; desktop capture-principles DCP-2 owns the guarantee).
      await stopCapture(true);
      isRecording = false;
    } else {
      // Not recording — nothing is in flight; just normalise the pending list.
      await commitWithCompleteness();
    }

    const actions = adapter.getPendingActions();
    const nextStepNumber = committedStepNumber(activeSteps, logicalId);

    const step = createStep({
      narration,
      narration_source: source,
      step_number: nextStepNumber,
      actions: [...actions],
      logical_id: logicalId ?? undefined,
    });

    addStepRecord(activeRecording, step);
    adapter.clearPendingActions();
    pendingCount = 0;

    activeSteps = resolveActiveSteps(activeRecording);
    await saveState();
    notifyDataEvent(); // step commit is a meaningful local data event

    inputEl.value = '';
    if (inputEl === narrationInput) btnCommitStep.disabled = true;
    clearLiveActionList();
    renderStepList();

    // The commit replaced the re-recorded step: the re-record is over.
    endRerecord();
    focusNextStepStart(btnCommitStep);

    if (wasRecording && !pauseAfterCommit) {
      await startPlainCapture();
      isRecording = true;
    }
  } finally {
    commitInProgress = false;
    commitWasRecording = false;
    pauseAfterCommit = false;
    updateRecordingUI();
    updateCommitButton();
  }
}

// ─── Step list ────────────────────────────────────────────────────────────────

function renderStepList() {
  stepListEl.innerHTML = '';
  stepCount.textContent = activeSteps.length;

  const htmlItems = renderStepListHtml(activeSteps);
  activeSteps.forEach((step, index) => {
    const wrapper = document.createElement('template');
    wrapper.innerHTML = htmlItems[index].trim();
    const li = wrapper.content.firstChild;

    const narrationEl = li.querySelector('.step-narration');
    narrationEl.addEventListener('click', () => openStepDetail(step));
    narrationEl.addEventListener('keydown', (e) => {
      const action = stepKeyAction(e);
      if (!action) return;
      e.preventDefault();
      if (action === 'open') openStepDetail(step);
      else moveStepByKey(step.logical_id, action);
    });
    li.querySelector('[data-action="edit"]').addEventListener('click', () => openRerecord(step));
    li.querySelector('[data-action="history"]').addEventListener('click', () =>
      openHistory(step.logical_id),
    );
    li.querySelector('[data-action="delete"]').addEventListener('click', () =>
      confirmDeleteStep(step.logical_id),
    );

    li.addEventListener('dragstart', onDragStart);
    li.addEventListener('dragover', onDragOver);
    li.addEventListener('drop', onDrop);
    li.addEventListener('dragend', onDragEnd);

    stepListEl.appendChild(li);
  });
}

// ─── Re-record ────────────────────────────────────────────────────────────────

async function openRerecord(step) {
  if (closeInFlight()) return;
  rerecordLogicalId = step.logical_id;
  previousRecordingView = isRecording;
  // Waited for, so the discard below takes what the stop drains too: it
  // belongs to the step left, not to the re-record's take (DCP-2).
  if (isRecording) {
    await stopCapture(true);
    isRecording = false;
  }
  adapter.clearPendingActions();
  pendingCount = 0;
  clearLiveActionList();

  // Show re-record banner
  rerecordBanner.classList.remove('hidden');
  rerecordBannerText.textContent = `Re-recording: ${step.narration || step.step_type || 'step'}`;

  // Pre-fill narration if in narration mode
  if (recordingMode === 'narration' && step.narration) {
    narrationInput.value = step.narration;
  }

  // Start fresh capture for re-recording. Its take is hidden by the
  // recording, so no capture timings are measured while the re-record is open.
  await invoke('set_capture_timings_measuring', { measuring: false });
  await startCapture();
  isRecording = true;
  updateRecordingUI();
  updateCommitButton();
}

/**
 * Start a capture that is not a re-record's. No capture timings are measured
 * while a re-record is open, so the capture is told to measure first: the hold
 * a re-record set never outlasts the next such start.
 */
async function startPlainCapture() {
  // A new capture has fresh hooks: a warning about the last one is over.
  captureWarning.classList.add('hidden');
  await invoke('set_capture_timings_measuring', { measuring: true });
  await startCapture();
}

/**
 * Start a capture, telling it first which recording it records into and the
 * windows that recording's entries are in (its steps, every version, and the
 * step's pending actions): a window the last capture in the same recording
 * introduced stays introduced only while the recording holds an entry in it,
 * so one only discarded actions held takes its switch again (DCP-20,
 * docent#1125).
 */
async function startCapture() {
  const windows = new Set();
  const note = (action) => action.context_id != null && windows.add(action.context_id);
  for (const step of activeRecording?.steps ?? []) (step.actions ?? []).forEach(note);
  adapter.getPendingActions().forEach(note);
  await invoke('set_recording_contexts', {
    recording: activeRecording?.recording_id ?? '',
    windows: [...windows],
  });
  await invoke('start_capture', { pid: null });
}

/**
 * End a re-record without committing it: forget the step it targets, hide its
 * banner and clear the narration it pre-filled. A no-op when none is active.
 */
function endRerecord() {
  if (rerecordLogicalId === null) return;
  rerecordLogicalId = null;
  previousRecordingView = null;
  rerecordBanner.classList.add('hidden');
  narrationInput.value = '';
}

/**
 * End a re-record without committing it and discard what it captured, which
 * belongs to the step it targeted: Cancel, the ways out of the recording view
 * and entering a recording use it. A no-op when none is active.
 */
function discardRerecord() {
  if (rerecordLogicalId === null) return;
  endRerecord();
  clearLiveActionList();
  adapter.clearPendingActions();
  pendingCount = 0;
}

btnRerecordCancel.addEventListener('click', async () => {
  if (closeInFlight()) return;
  const wasRecordingBefore = previousRecordingView;
  const resume = wasRecordingBefore && isRecording;
  // The capture is stopped first and waited for (DCP-2: what its stop drains
  // arrives apart from the stop's result), so the discard below also discards
  // what the stop drains: typing still open in its field belongs to the
  // re-record (#980). A re-record paused after a recording that was running
  // has no capture to stop.
  if (isRecording) await stopCapture(true);
  else if (!wasRecordingBefore) await stopCapture(false);
  isRecording = false;
  discardRerecord();
  settleFocus('recording');

  try {
    if (resume) {
      // The capture runs again as the recording's own, and measures again.
      await startPlainCapture();
      isRecording = true;
    }
  } finally {
    // A start that fails leaves the badge saying what is true: not recording.
    updateRecordingUI();
    updateCommitButton();
  }
});

// The commit buttons (both narration and simple mode) already pass
// rerecordLogicalId when it's set. After commit, hide the banner.

// ─── History ──────────────────────────────────────────────────────────────────

function openHistory(logical_id) {
  if (!activeRecording) return;
  const versions = getStepHistory(activeRecording, logical_id);

  historyList.innerHTML = '';
  versions.forEach((v, i) => {
    const li = document.createElement('li');
    li.className = 'history-item' + (i === 0 ? ' history-item--active' : '');
    li.innerHTML = `
      <span class="history-time">${new Date(v.created_at).toLocaleTimeString()}</span>
      <span class="history-narration">${escapeHtml(v.narration || v.step_type || '')}</span>
      ${v.deleted ? '<span class="badge badge--deleted">deleted</span>' : ''}
    `;
    historyList.appendChild(li);
  });

  showView('history');
}

btnHistoryBack.addEventListener('click', () => showView('recording'));

// ─── Step detail ──────────────────────────────────────────────────────────────

function openStepDetail(step) {
  const label =
    step.narration ||
    (step.step_type ? `${step.step_type}${step.expect ? ' (' + step.expect + ')' : ''}` : 'Step');
  stepDetailTitle.textContent = `Step ${step.step_number}: ${label}`;
  stepDetailList.innerHTML = '';

  const htmlItems = renderStepDetailHtml(step.actions);
  htmlItems.forEach((html) => {
    const wrapper = document.createElement('template');
    wrapper.innerHTML = html.trim();
    stepDetailList.appendChild(wrapper.content.firstChild);
  });

  showView('stepDetail');
}

btnStepDetailBack.addEventListener('click', () => showView('recording'));

// ─── Delete step ──────────────────────────────────────────────────────────────

async function confirmDeleteStep(logical_id) {
  if (!(await confirm('Delete this step? History will be preserved.'))) return;
  deleteStep(activeRecording, logical_id);
  activeSteps = resolveActiveSteps(activeRecording);
  await saveState();
  renderStepList();
}

// ─── Drag-and-drop reorder ────────────────────────────────────────────────────

let dragSrc = null;

function onDragStart(e) {
  dragSrc = this;
  e.dataTransfer.effectAllowed = 'move';
  this.classList.add('dragging');
}

function onDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  this.classList.add('drag-over');
}

function onDrop(e) {
  e.preventDefault();
  if (dragSrc === this) return;
  const items = [...stepListEl.querySelectorAll('.step-item')];
  const srcIdx = items.indexOf(dragSrc);
  const dstIdx = items.indexOf(this);
  if (srcIdx < dstIdx) stepListEl.insertBefore(dragSrc, this.nextSibling);
  else stepListEl.insertBefore(dragSrc, this);
}

async function onDragEnd() {
  document
    .querySelectorAll('.step-item')
    .forEach((el) => el.classList.remove('dragging', 'drag-over'));
  const currentIds = [...stepListEl.querySelectorAll('.step-item')].map((el) => el.dataset.logical);
  const originalIds = activeSteps.map((s) => s.logical_id);
  const changed = currentIds.some((id, i) => id !== originalIds[i]);
  if (changed) await persistReorder();
}

async function persistReorder(orderedIds = currentStepOrder()) {
  reorderSteps(activeRecording, orderedIds);
  activeSteps = resolveActiveSteps(activeRecording);
  await saveState();
  renderStepList();
  return true;
}

function currentStepOrder() {
  return [...stepListEl.querySelectorAll('.step-item')].map((el) => el.dataset.logical);
}

// Alt+Up and Alt+Down on a step's text move the step one place, as a drag does.
// Focus stays on the moved step, and the status region says where it went.
async function moveStepByKey(logicalId, direction) {
  const ids = currentStepOrder();
  const next = movedOrder(ids, logicalId, direction);
  if (!next) return;
  if (!(await persistReorder(next))) return;
  const place = next.indexOf(logicalId) + 1;
  document.getElementById('step-reorder-status').textContent = movedStatusText(
    ids.indexOf(logicalId) + 1,
    place,
    next.length,
  );
  stepListEl
    .querySelector(`.step-item[data-logical="${CSS.escape(logicalId)}"] .step-narration`)
    ?.focus();
}

// ─── Theme ────────────────────────────────────────────────────────────────────

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme ?? 'auto');
}

function loadTheme() {
  const theme = sessionState.settings.theme ?? 'auto';
  applyTheme(theme);
  themeRadios.forEach((r) => {
    r.checked = r.value === theme;
  });
}

themeRadios.forEach((radio) => {
  radio.addEventListener('change', async () => {
    if (!radio.checked) return;
    applyTheme(radio.value);
    sessionState.settings.theme = radio.value;
    await saveState();
  });
});

// ─── Settings view ────────────────────────────────────────────────────────────

let settingsReturnView = 'projects';

async function loadAndPopulateDispatchSettings() {
  settingsEndpointUrl.value = dispatchSettings.endpointUrl ?? '';
  settingsApiKey.value = dispatchSettings.apiKey ?? '';
  settingsEndpointError.textContent = '';
  settingsEndpointError.classList.add('hidden');
}

btnSettingsDispatchSave.addEventListener('click', async () => {
  const url = settingsEndpointUrl.value.trim();
  const apiKey = settingsApiKey.value.trim();
  const error = validateEndpointUrl(url);
  if (error) {
    settingsEndpointError.textContent = error;
    settingsEndpointError.classList.remove('hidden');
    return;
  }
  settingsEndpointError.textContent = '';
  settingsEndpointError.classList.add('hidden');

  const held = {
    endpointUrl: sessionState.settings.endpointUrl,
    apiKey: sessionState.settings.apiKey,
  };
  sessionState.settings.endpointUrl = url || null;
  sessionState.settings.apiKey = apiKey || null;
  try {
    await persistState();
  } catch (err) {
    // Not saved: the model keeps what it held, so no later save writes it, and
    // the error line says why, as the seam's own settings save words it.
    sessionState.settings.endpointUrl = held.endpointUrl;
    sessionState.settings.apiKey = held.apiKey;
    settingsEndpointError.textContent = `Failed to save settings: ${err.message}`;
    settingsEndpointError.classList.remove('hidden');
    return;
  }
  dispatchSettings = {
    endpointUrl: sessionState.settings.endpointUrl,
    apiKey: sessionState.settings.apiKey,
  };
  updateDispatchButton();
});

function updateDispatchButton() {
  if (!dispatchSettings.endpointUrl) {
    btnDispatchProject.disabled = true;
    btnDispatchProject.title = 'Configure an endpoint in Settings to enable dispatch';
    return;
  }
  const hasActiveSteps = shouldDispatchButtonBeEnabled(dispatchSettings, activeProject);

  // Post-send cooldown: hold the button disabled briefly after a send to
  // guard against rapid re-dispatch, counting down a remaining-seconds hint.
  const cooldownRemaining = dispatchCooldown.remainingMs();
  if (cooldownRemaining > 0) {
    btnDispatchProject.disabled = true;
    btnDispatchProject.title = `Just sent — wait ${Math.ceil(cooldownRemaining / 1000)}s before sending again`;
    scheduleCooldownRefresh();
    return;
  }

  btnDispatchProject.disabled = !hasActiveSteps;
  btnDispatchProject.title = hasActiveSteps ? '' : 'No recordings with active steps';
}

/**
 * While a post-send cooldown is active, re-evaluate the dispatch button once a
 * second so the countdown hint advances and the button re-enables on its own.
 */
function scheduleCooldownRefresh() {
  if (cooldownTimer !== null) return;
  cooldownTimer = setInterval(() => {
    if (dispatchCooldown.canSend()) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    updateDispatchButton();
  }, 1000);
}

// ─── Sync settings ────────────────────────────────────────────────────────────

async function loadAndPopulateSyncSettings() {
  settingsSyncUrl.value = syncSettings.serverUrl ?? '';
  settingsSyncApiKey.value = syncSettings.apiKey ?? '';
  settingsSyncError.textContent = '';
  settingsSyncError.classList.add('hidden');
}

btnSettingsSyncSave.addEventListener('click', async () => {
  const url = settingsSyncUrl.value.trim();
  const apiKey = settingsSyncApiKey.value.trim();

  // Validate URL if non-empty
  if (url) {
    const error = validateEndpointUrl(url);
    if (error) {
      settingsSyncError.textContent = error;
      settingsSyncError.classList.remove('hidden');
      return;
    }
  }

  settingsSyncError.textContent = '';
  settingsSyncError.classList.add('hidden');

  try {
    // The values this save stores: an empty sync server URL clears the key with
    // it, whatever the key field still holds (the seam's member contract in the
    // PlatformAdapter typedef, shared/views/adapter.js).
    const nextUrl = url || null;
    const nextKey = nextUrl ? apiKey || null : null;
    const changed =
      settingsFingerprint(nextUrl, nextKey) !==
      settingsFingerprint(syncSettings.serverUrl, syncSettings.apiKey);
    await adapter.saveSyncSettings(url, apiKey);
    // Mirror the seam's write back into sessionState before anything saves it
    // again; why, and what the null does, is the paragraph above DSH-2 in
    // docs/architecture/application/desktop/windows/application-shell.md.
    sessionState.settings.syncUrl = nextUrl;
    sessionState.settings.syncApiKey = nextKey;
    syncSettings = { serverUrl: nextUrl, apiKey: nextKey };
    if (changed) {
      // A changed endpoint or API key invalidates the prior Connection_Test and
      // turns Auto-Sync off until a fresh test passes (SP-23). This is a
      // settings change, not an auth failure: invalidate to the untested state
      // so Settings prompts a re-test; updateAutoSyncControls derives the
      // status line and the prompt from the stored result.
      await disableAutoSync({ invalidateTest: 'untested' });
    }
    updateSyncButton();
    updateAutoSyncControls();
  } catch (err) {
    settingsSyncError.textContent = err.message;
    settingsSyncError.classList.remove('hidden');
  }
});

function updateSyncButton() {
  // while Auto-Sync is active, hide the manual Sync button entirely and
  // provide no manual force-sync affordance (the ~60s backstop makes one
  // unnecessary). When Auto-Sync is off, show it and gate on an endpoint being
  // configured and no sync already in flight.
  const autoActive = autoSyncHost !== null;
  btnSync.classList.toggle('hidden', autoActive);
  btnSync.disabled = autoActive || !syncSettings.serverUrl || isSyncing;
}

// ─── Reconciliation-policy + Auto-Sync settings ──────────────────────
//
// These three client-local toggles are the settings half of the feature: the
// two Auto-Accept policy toggles and the Auto-Sync enable state machine.
// They are byte-identical in semantics and labels to the extension's, and
// their values are per-client (persisted via setSettings, never synced). The
// orchestrator reads the policy toggles each cycle; the
// background host reads `autoSync` via syncAutoSyncHostState().

/**
 * Reflect the persisted reconciliation-policy + Auto-Sync settings into the
 * Settings controls. Reads the normalized settings from the
 * durable SyncState so a never-persisted state shows the documented OFF defaults.
 * Also recomputes the Auto-Sync enable rule and the connection/status indicators.
 *
 * @returns {void}
 */
function loadAndPopulateReconciliationSettings() {
  const settings = getSettings(getSyncState() ?? {});
  toggleAutoAcceptUpdates.checked = settings.autoAcceptUpdates === true;
  toggleAutoAcceptDeletions.checked = settings.autoAcceptDeletions === true;
  // The status line and hint are derived from the stored result below.
  updateAutoSyncControls();
}

/**
 * Persist a reconciliation-policy toggle. The two settings are
 * independent booleans applied on the *next* sync cycle; changing one
 * never retroactively applies or reverses a prior cycle's outcomes.
 *
 * @param {'autoAcceptUpdates'|'autoAcceptDeletions'} key
 * @param {boolean} value
 * @returns {Promise<void>}
 */
async function persistPolicySetting(key, value) {
  const state = (await loadSyncState(panelSyncStore)) ?? {};
  setSettings(state, { [key]: value });
  await saveSyncState(panelSyncStore, state);
}

toggleAutoAcceptUpdates.addEventListener('change', async () => {
  await persistPolicySetting('autoAcceptUpdates', toggleAutoAcceptUpdates.checked);
});

toggleAutoAcceptDeletions.addEventListener('change', async () => {
  await persistPolicySetting('autoAcceptDeletions', toggleAutoAcceptDeletions.checked);
});

/**
 * True when a passing Connection_Test is on record for the *current* server
 * settings: the stored outcome is `pass` AND the stored fingerprint
 * matches the plaintext fingerprint of the current endpoint + API key.
 * A settings change recomputes the fingerprint, so a stale pass no longer
 * matches and Auto-Sync is no longer enableable until a fresh test passes.
 *
 * @returns {boolean}
 */
function hasPassingConnectionTest() {
  if (!syncSettings.serverUrl) return false; // endpoint-present precondition
  const settings = getSettings(getSyncState() ?? {});
  if (settings.connectionTest !== 'pass') return false;
  const current = settingsFingerprint(syncSettings.serverUrl, syncSettings.apiKey);
  return settings.testedSettingsFingerprint === current;
}

/**
 * Recompute the Auto-Sync enable rule and refresh the three indicators in
 * Settings:
 *   - the Auto-Sync toggle is enableable ONLY when an endpoint is present AND a
 *     passing Connection_Test is on record for the current settings; otherwise
 *     it is disabled and (when off) shows a prompt explaining what is needed;
 *   - the toggle reflects the persisted `autoSync` value;
 *   - the "Auto-sync active" status shows only while the host is actually running;
 *   - the needs-retest flag (set by a 401/403 auto-disable) surfaces as an
 *     error-flavored connection status.
 *
 * @returns {void}
 */
function updateAutoSyncControls() {
  const settings = getSettings(getSyncState() ?? {});
  const enabled = settings.autoSync === true;
  const active = autoSyncHost !== null;
  const canEnable = hasPassingConnectionTest();

  // The toggle is enableable only when the rule is met; keep it checked only
  // while genuinely enabled so a forced-off state (settings change / auth
  // disable) is reflected immediately.
  toggleAutoSync.checked = enabled;
  toggleAutoSync.disabled = !canEnable && !enabled;

  // Active indicator: only while the background host is running.
  settingsAutoSyncStatus.classList.toggle('hidden', !active);

  // The hint says what is missing while Auto-Sync cannot be turned on, and the
  // status line reads the stored result for the current settings; both texts
  // are the shared ones the extension shows.
  const hint = autoSyncHint(settings, {
    hasServer: !!syncSettings.serverUrl,
    active: enabled,
    enableable: canEnable,
  });
  settingsAutoSyncHint.classList.toggle('is-error', !!hint?.isError);
  settingsAutoSyncHint.classList.toggle('hidden', !hint);
  settingsAutoSyncHint.textContent = hint?.text ?? '';
  if (!connectionTestInFlight) {
    const line = connectionStatusLine(settings, syncSettings.serverUrl, syncSettings.apiKey);
    if (line) showConnectionStatus(line.text, line.tone === 'ok' ? 'is-ok' : 'is-error');
    else hideConnectionStatus();
  }
  btnTestConnection.disabled = !syncSettings.serverUrl || connectionTestInFlight;
}

/**
 * Render the Connection_Test result line under the Test-connection button.
 *
 * @param {string} message
 * @param {'is-ok'|'is-error'|''} [flavor='']
 * @returns {void}
 */
function showConnectionStatus(message, flavor = '') {
  settingsConnectionStatus.textContent = message;
  settingsConnectionStatus.classList.remove('hidden', 'is-ok', 'is-error');
  if (flavor) settingsConnectionStatus.classList.add(flavor);
}

/** Hide the Connection_Test result line. */
function hideConnectionStatus() {
  settingsConnectionStatus.textContent = '';
  settingsConnectionStatus.classList.add('hidden');
  settingsConnectionStatus.classList.remove('is-ok', 'is-error');
}

btnTestConnection.addEventListener('click', async () => {
  // The button is disabled without a sync server and while a test runs; guard
  // anyway, so testConnection is never called without an endpoint.
  if (connectionTestInFlight || !syncSettings.serverUrl) return;

  connectionTestInFlight = true;
  btnTestConnection.disabled = true;
  showConnectionStatus('Testing…');
  // The result is stored with the fingerprint of the settings it was taken
  // against, a failure too, so the status line shows it for those settings and
  // the enable rule counts only a pass for the current ones (SP-23).
  const fingerprint = settingsFingerprint(syncSettings.serverUrl, syncSettings.apiKey);
  let reason;
  try {
    ({ reason } = await testConnection(syncSettings.serverUrl, syncSettings.apiKey));
  } catch {
    // testConnection classifies network failures itself and never throws; a
    // last-resort guard so the line never stays at "Testing…".
    reason = 'unreachable';
  }
  try {
    const state = (await loadSyncState(panelSyncStore)) ?? {};
    setSettings(state, { connectionTest: reason, testedSettingsFingerprint: fingerprint });
    await saveSyncState(panelSyncStore, state);
  } finally {
    connectionTestInFlight = false;
    updateAutoSyncControls();
  }
});

toggleAutoSync.addEventListener('change', async () => {
  if (toggleAutoSync.checked) {
    // Enforce the enable rule defensively even though the toggle is disabled when
    // it is unmet: only persist autoSync=true when an endpoint is present AND a
    // fresh Connection_Test passes.
    if (!hasPassingConnectionTest()) {
      toggleAutoSync.checked = false;
      updateAutoSyncControls();
      return;
    }
    const state = (await loadSyncState(panelSyncStore)) ?? {};
    setSettings(state, { autoSync: true });
    await saveSyncState(panelSyncStore, state);
    // Start the background host for the now-enabled setting.
    syncAutoSyncHostState();
  } else {
    // Toggling off persists autoSync=false and tears the host down, but does NOT
    // invalidate the passing Connection_Test (the user can flip it back on).
    await disableAutoSync();
  }
  updateAutoSyncControls();
});

btnSync.addEventListener('click', () => handleSync());

async function handleSync() {
  if (isSyncing) return;
  isSyncing = true;
  updateSyncButton();
  btnSync.textContent = 'Syncing…';

  try {
    // Schema (push-side docent_format stamp) + generated validator (applied to
    // each pulled payload), both from the adapter.
    const schema = await adapter.loadSchema();
    const validator = await adapter.loadValidator();

    // The merge reaches `sessionState.projects` through `liveState.adopt` in
    // the cycle's reconcile step, and is written with the sync state there.
    const { result } = await sync(
      syncSettings.serverUrl,
      syncSettings.apiKey,
      sessionState.projects,
      schema,
      validator,
      syncStore,
      liveState,
    );

    // Show summary
    showSyncSummary(result);

    // The person may have moved on while the sync ran.
    await refreshViewAfterSync();
  } catch (err) {
    alert(`Sync failed: ${err.message}`);
  } finally {
    isSyncing = false;
    btnSync.textContent = 'Sync';
    updateSyncButton();
  }
}

function showSyncSummary(result) {
  if (result.halted) {
    // Why the cycle halted, so the user can act. Auth is the only halt that
    // maps to a settings fix; the capture and internal halts are transient and
    // resolve by ending capture or by syncing again.
    alert(syncHaltMessage(result.haltReason));
    return;
  }
  const parts = [];
  if (result.pushed.length > 0)
    parts.push(`Pushed ${result.pushed.length} project${result.pushed.length !== 1 ? 's' : ''}`);
  if (result.pulled.length > 0)
    parts.push(`Pulled ${result.pulled.length} project${result.pulled.length !== 1 ? 's' : ''}`);
  const mismatched = result.mismatched ?? [];
  if (mismatched.length > 0)
    parts.push(
      `Skipped ${mismatched.length} incompatible project${mismatched.length !== 1 ? 's' : ''}`,
    );
  // New graded-reconciliation counts: items deferred for the user to act
  // on — incoming changes to review-and-accept, and divergences in conflict.
  const review = result.review ?? [];
  const conflicts = result.conflicts ?? [];
  // Auto-applied outcomes: fast-forward updates and server-side
  // deletions applied automatically because the matching Auto-Accept policy is ON.
  const autoAppliedUpdates = result.autoAppliedUpdates ?? [];
  const autoAppliedDeletions = result.autoAppliedDeletions ?? [];
  if (autoAppliedUpdates.length > 0)
    parts.push(
      `Auto-applied ${autoAppliedUpdates.length} update${autoAppliedUpdates.length !== 1 ? 's' : ''}`,
    );
  if (autoAppliedDeletions.length > 0)
    parts.push(
      `Auto-applied ${autoAppliedDeletions.length} deletion${autoAppliedDeletions.length !== 1 ? 's' : ''}`,
    );
  if (review.length > 0)
    parts.push(`${review.length} change${review.length !== 1 ? 's' : ''} to review`);
  if (conflicts.length > 0)
    parts.push(`${conflicts.length} conflict${conflicts.length !== 1 ? 's' : ''}`);
  if (result.errors.length > 0)
    parts.push(`${result.errors.length} error${result.errors.length !== 1 ? 's' : ''}`);
  if (parts.length === 0) parts.push('Everything up to date');

  let message = parts.join('. ') + '.';
  // Nudge the user toward the attention indicators when there is something to resolve.
  if (review.length > 0 || conflicts.length > 0) {
    message +=
      '\n\nProjects and recordings needing your attention are marked in the list — ' +
      'select a marker to review or resolve them.';
  }
  // Spell out why incompatible projects were skipped so the user can act
  // (update Docent, or pin the producing version).
  if (mismatched.length > 0) {
    message +=
      '\n\nSkipped (incompatible format):\n' + mismatched.map((m) => `• ${m.message}`).join('\n');
  }
  alert(message);
}

// ─── Conflict-resolution workflow (shared indicators + workflow) ────────────────
//
// The resolution UI is the parity-bearing half of the feature: both panels
// render the SAME shared indicators (renderIndicatorBadge) and the SAME workflow
// (renderWorkflow) from sync-conflict-ui.js, and wire the UI_ACTIONS hooks to the
// shared resolution functions (acceptReview / declineReview / resolveConflict).
// The workflow is hosted in the shared views' resolution view, as on the
// extension (sync-resolution-ui.md).

const workflowBody = $('sync-workflow-body');
/** The Unit whose resolution item the view shows or Settings covers, else null. */
let openWorkflowUnitRef = null;
// The item the open workflow shows, as it was when drawn: a keep is bound to it.
let openWorkflowItem = null;

/**
 * Attach a shared attention badge to a list row when its Unit needs attention.
 * The badge HTML (with the stable `data-action="open-workflow"` / `data-unit-ref`
 * hooks) comes from the shared `renderIndicatorBadge`, so it is byte-identical to
 * the extension's. Activating it opens the workflow for that Unit.
 *
 * @param {HTMLElement} li - the rendered list row
 * @param {import('../shared/sync-conflict-ui.js').AttentionIndicator | null} indicator
 * @returns {void}
 */
function attachAttentionBadge(li, indicator) {
  const html = renderIndicatorBadge(indicator);
  if (!html) return;
  const wrapper = document.createElement('template');
  wrapper.innerHTML = html.trim();
  const badge = wrapper.content.firstChild;
  // The badge lives alongside the open/delete controls in the row's action area.
  const actions = li.querySelector('.card-item-actions') ?? li;
  actions.insertBefore(badge, actions.firstChild);
  badge.addEventListener('click', () => {
    if (badge.dataset.action === UI_ACTIONS.OPEN_WORKFLOW) {
      openConflictWorkflow(badge.dataset.unitRef);
    }
  });
}

/**
 * Attach the project-ROW attention badges to a project row. Renders
 * each {@link ProjectRowBadge} from {@link getProjectRowIndicators} and wires its
 * activation by scope: the project Unit's OWN badge opens that Unit's resolution
 * workflow (`open-workflow`); a rolled-up recordings badge opens the
 * project so its per-recording badges become visible (`open-project`).
 *
 * @param {HTMLElement} li - the project list row
 * @param {import('../shared/sync-conflict-ui.js').ProjectRowBadge[]} badges
 */
function attachProjectRowBadges(li, badges) {
  if (!badges || badges.length === 0) return;
  const actions = li.querySelector('.card-item-actions') ?? li;
  // Insert in reverse so the rendered order (own, conflict roll-up, review
  // roll-up) is preserved when each is placed before the existing controls.
  for (let i = badges.length - 1; i >= 0; i--) {
    const html = renderProjectRowBadge(badges[i]);
    if (!html) continue;
    const wrapper = document.createElement('template');
    wrapper.innerHTML = html.trim();
    const badge = wrapper.content.firstChild;
    badge.addEventListener('click', () => {
      if (badge.dataset.action === UI_ACTIONS.OPEN_PROJECT) {
        openProject(badge.dataset.projectId);
      } else if (badge.dataset.action === UI_ACTIONS.OPEN_WORKFLOW) {
        openConflictWorkflow(badge.dataset.unitRef);
      }
    });
    actions.insertBefore(badge, actions.firstChild);
  }
}

/** Forget the open resolution item; the view in front stays. */
function forgetOpenWorkflow() {
  openWorkflowUnitRef = null;
  openWorkflowItem = null;
}

/**
 * Leave the resolution view for the view it was opened from: the open project,
 * or the projects list when no project is open, each redrawn so its badges
 * read the current sync state.
 */
function leaveWorkflow() {
  forgetOpenWorkflow();
  if (activeProject) {
    renderProjectDetail();
    showView('project');
  } else {
    renderProjectsList();
  }
}

$('btn-sync-workflow-back').addEventListener('click', leaveWorkflow);

/**
 * Redraw the open resolution item from the current sync state, or, where the
 * state holds nothing to resolve for it any more, close it and say so. While
 * another view covers it, it is left for `returnFromSettings` to redraw.
 */
function refreshOpenWorkflow() {
  const unitRef = openWorkflowUnitRef;
  if (!unitRef) return;
  // Covered by Settings: redrawn when the person goes back to it.
  if (views.syncWorkflow.classList.contains('hidden')) return;
  if (renderWorkflow(getSyncState(), unitRef).kind === null) {
    leaveWorkflow();
    alert(syncSettledNotice(unitRef, sessionState.projects));
    return;
  }
  openConflictWorkflow(unitRef);
}

/**
 * Open the shared resolution workflow for a Unit. The shared
 * `renderWorkflow` routes the Unit to the correct interface and enforces the
 * wrong-interface guard: a Review opens the accept/decline view, a
 * Conflict opens the local-vs-incoming chooser. The returned HTML is inserted
 * into the overlay and its UI_ACTIONS controls are wired to the shared resolution
 * functions.
 *
 * @param {string} unitRef - the Unit to resolve (from the badge's data-unit-ref)
 * @param {('review'|'conflict')} [requestedKind] - the interface the user tried
 *   to open; omit for the normal activate-the-indicator path
 * @returns {void}
 */
function openConflictWorkflow(unitRef, requestedKind = null) {
  const { kind, html } = renderWorkflow(
    getSyncState(),
    unitRef,
    requestedKind,
    sessionState.projects,
  );
  if (kind === null) {
    // Nothing to resolve (already resolved): back to the views it was opened from.
    leaveWorkflow();
    return;
  }
  workflowBody.innerHTML = html;
  openWorkflowUnitRef = unitRef;
  showView('syncWorkflow');
  openWorkflowItem = routeWorkflow(getSyncState(), unitRef, requestedKind).item;

  // Wire the shared action hooks to the shared resolution functions. Each
  // handler persists the mutated SyncState through the SyncStore and re-renders.
  const onClick = (action, handler) => {
    const el = workflowBody.querySelector(`[data-action="${action}"]`);
    if (el && !el.disabled) el.addEventListener('click', handler);
  };
  onClick(UI_ACTIONS.ACCEPT_REVIEW, () => handleAcceptReview(unitRef));
  onClick(UI_ACTIONS.DECLINE_REVIEW, () => handleDeclineReview(unitRef));
  onClick(UI_ACTIONS.RESOLVE_KEEP_LOCAL, () => handleResolveConflict(unitRef, 'local'));
  onClick(UI_ACTIONS.RESOLVE_KEEP_INCOMING, () => handleResolveConflict(unitRef, 'incoming'));
}

/**
 * Persist the mutated SyncState through the SyncStore adapter and refresh the
 * affected views. Shared by all resolution outcomes so the durable store and the
 * UI are updated in lock-step.
 *
 * @param {import('../shared/conflict-resolution.js').ResolutionResult} result
 * @returns {Promise<void>}
 */
async function persistResolution(result) {
  // The shared resolution functions return the updated projects array and mutate
  // the in-memory SyncState in place. Persisting through the SyncStore adapter
  // (saveSyncState → panelSyncStore.save) writes the SyncState back into sessionState
  // AND flushes the whole Tauri blob, so the durable conflict state and the
  // local projects are persisted together in one write.
  sessionState.projects = result.projects;
  await saveSyncState(panelSyncStore, getSyncState() ?? {});
  if (activeProject) {
    activeProject =
      sessionState.projects.find((p) => p.project_id === activeProject.project_id) ?? null;
  }
}

async function handleAcceptReview(unitRef) {
  const result = acceptReview(getSyncState(), sessionState.projects, unitRef);
  if (!result.ok) {
    // Not applied (the item is gone or needs the other interface): redraw it.
    openConflictWorkflow(unitRef);
    return;
  }
  await persistResolution(result);
  leaveWorkflow();
}

async function handleDeclineReview(unitRef) {
  const result = declineReview(getSyncState(), sessionState.projects, unitRef);
  if (!result.ok) {
    openConflictWorkflow(unitRef);
    return;
  }
  await persistResolution(result);
  leaveWorkflow();
}

/**
 * Resolve a Conflict by the user's keep-local / keep-incoming choice, through
 * the shared builder the extension uses too (sync-protocol SP-16). The choice
 * is bound to the conflict as the view showed it, and where, under an identity
 * both sides hold, the other side holds a content the chosen side lacks, the
 * keep discards it only once the person confirmed it, through the shared
 * `askToKeepSide` the extension panel uses too.
 *
 * @param {string} unitRef
 * @param {('local'|'incoming')} side - which version the user chose to keep
 * @returns {Promise<void>}
 */
async function handleResolveConflict(unitRef, side) {
  const shown = openWorkflowUnitRef === unitRef ? openWorkflowItem : null;
  if (!shown) {
    leaveWorkflow();
    return;
  }
  const decision = await askToKeepSide(shown, side, (question) => confirm(question));
  if (!decision) return;

  // A sync can end while the question is open and replace the sync state, so
  // the state, the item and the resolved state are read again after it, and
  // resolveConflict carries the choice out only on the conflict as shown.
  const state = getSyncState();
  const item = state?.conflicts?.[unitRef];
  if (!item) {
    refreshOpenWorkflow();
    return;
  }
  // The shared builder both platforms' sync hosts use; a chosen side that is
  // absent is accepting the deletion.
  const resolvedState = buildResolvedState(item, side);
  const result = resolveConflict(state, sessionState.projects, unitRef, resolvedState, decision);
  if (!result.ok) {
    if (result.reason === 'stale' || result.reason === 'needs-confirmation') {
      alert(DISCARD_QUESTION_STALE);
      refreshOpenWorkflow();
      return;
    }
    openConflictWorkflow(unitRef);
    return;
  }
  await persistResolution(result);
  leaveWorkflow();
}

btnSettings.addEventListener('click', () => {
  if (!views.settings.classList.contains('hidden')) {
    returnFromSettings();
    return;
  }
  const current = Object.entries(views).find(
    ([key, el]) => key !== 'settings' && el && !el.classList.contains('hidden'),
  );
  settingsReturnView = current ? current[0] : 'projects';
  loadAndPopulateDispatchSettings();
  loadAndPopulateSyncSettings();
  loadAndPopulateReconciliationSettings();
  showView('settings');
});

/**
 * Show the view Settings was opened from again. A resolution item is redrawn
 * from the current sync state, since a sync may have ended while Settings
 * covered it.
 */
function returnFromSettings() {
  showView(settingsReturnView);
  if (settingsReturnView === 'project') updateDispatchButton();
  if (settingsReturnView === 'syncWorkflow') refreshOpenWorkflow();
}

btnSettingsBack.addEventListener('click', returnFromSettings);

// ─── Target application selection (desktop-specific) ──────────────────────────

async function loadWindowList() {
  if (!targetAppSelect) return;
  try {
    const windows = await invoke('list_windows');
    targetAppSelect.innerHTML = '<option value="">All applications</option>';
    for (const win of windows) {
      const opt = document.createElement('option');
      opt.value = String(win.pid);
      opt.textContent = `${win.process_name} — ${win.title}`;
      targetAppSelect.appendChild(opt);
    }
    // Sync the target PID with current selection (resets to "all" after refresh)
    await syncTargetPid();
  } catch (err) {
    console.warn('[Docent] Failed to list windows:', err);
  }
}

async function syncTargetPid() {
  if (!targetAppSelect) return;
  const pid = targetAppSelect.value ? parseInt(targetAppSelect.value, 10) : null;
  try {
    await invoke('set_target_pid', { pid });
  } catch (err) {
    console.warn('[Docent] Failed to set target PID:', err);
  }
}

if (btnRefreshApps) {
  btnRefreshApps.addEventListener('click', () => loadWindowList());
}

if (targetAppSelect) {
  targetAppSelect.addEventListener('change', () => syncTargetPid());
}

// ─── Self-capture exclusion toggle ────────────────────────────────────────────

// The checkbox takes the stored choice at Init, once the state is loaded.
if (selfCaptureToggle) {
  selfCaptureToggle.addEventListener('change', async () => {
    sessionState.settings.selfCaptureExclusion = selfCaptureToggle.checked;
    await saveState();
    try {
      await invoke('set_self_capture_exclusion', { enabled: selfCaptureToggle.checked });
    } catch (err) {
      console.warn('[Docent] Failed to set self-capture exclusion:', err);
    }
  });
}

// ─── Metadata editor ──────────────────────────────────────────────────────────

function renderMetadataList(container, metadata) {
  container.innerHTML = '';
  for (const { key, text, stored } of metadataRowsFor(metadata)) {
    const row = document.createElement('div');
    row.className = 'metadata-row';
    row.innerHTML = `
      <input class="metadata-key" type="text" value="${escapeHtml(key)}" placeholder="key" />
      <span class="metadata-eq">=</span>
      <input class="metadata-value" type="text" value="${escapeHtml(text)}" placeholder="value (comma = list)" />
      <button class="btn btn--ghost btn--sm metadata-remove" title="Remove" aria-label="Remove">&times;</button>
    `;
    // The stored entry the row was drawn from: the shared editor writes an
    // untouched row back with it (shared/views/metadata-editor.js).
    row.storedMetadata = stored;
    container.appendChild(row);
  }
}

/** The map a save writes for what the list holds now, over the map it was drawn from. */
function readMetadataList(container, stored) {
  const rows = [...container.querySelectorAll('.metadata-row')].map((row) => ({
    key: row.querySelector('.metadata-key').value,
    text: row.querySelector('.metadata-value').value,
    stored: row.storedMetadata,
  }));
  return collectMetadata(rows, stored);
}

function addMetadataRow(container) {
  const row = document.createElement('div');
  row.className = 'metadata-row';
  row.innerHTML = `
    <input class="metadata-key" type="text" value="" placeholder="key" />
    <span class="metadata-eq">=</span>
    <input class="metadata-value" type="text" value="" placeholder="value (comma = list)" />
    <button class="btn btn--ghost btn--sm metadata-remove" title="Remove" aria-label="Remove">&times;</button>
  `;
  container.appendChild(row);
}

// Project metadata
btnAddProjectMetadata.addEventListener('click', () => {
  addMetadataRow(projectMetadataList);
});

projectMetadataList.addEventListener('click', async (e) => {
  if (e.target.classList.contains('metadata-remove')) {
    e.target.closest('.metadata-row').remove();
    const metadata = readMetadataList(projectMetadataList, activeProject.metadata);
    if (metadata) activeProject.metadata = metadata;
    else delete activeProject.metadata;
    await saveState();
  }
});

projectMetadataList.addEventListener('change', async () => {
  const metadata = readMetadataList(projectMetadataList, activeProject.metadata);
  if (metadata) activeProject.metadata = metadata;
  else delete activeProject.metadata;
  await saveState();
});

// Recording metadata
btnAddRecordingMetadata.addEventListener('click', () => {
  addMetadataRow(recordingMetadataList);
});

recordingMetadataList.addEventListener('click', async (e) => {
  if (e.target.classList.contains('metadata-remove')) {
    e.target.closest('.metadata-row').remove();
    const metadata = readMetadataList(recordingMetadataList, activeRecording.metadata);
    if (metadata) activeRecording.metadata = metadata;
    else delete activeRecording.metadata;
    await saveState();
  }
});

recordingMetadataList.addEventListener('change', async () => {
  const metadata = readMetadataList(recordingMetadataList, activeRecording.metadata);
  if (metadata) activeRecording.metadata = metadata;
  else delete activeRecording.metadata;
  await saveState();
});

// ─── Init ─────────────────────────────────────────────────────────────────────

// The page is inert until the startup below has read the saved projects: a
// click before then would save over them, and a view a click opened would be
// taken back by the drawing of the projects list (docent#1141). It takes input
// once the steps have run, or failed, and before the list is drawn, since
// focus can only land on a control once the page is not inert.
try {
  await loadState();
  loadTheme();
  loadRecordingMode();
  await loadWindowList();
  updateSyncButton();

  // Set initial self-capture exclusion based on persisted setting, and show it
  if (selfCaptureToggle) {
    selfCaptureToggle.checked = sessionState.settings.selfCaptureExclusion ?? true;
  }
  try {
    await invoke('set_self_capture_exclusion', {
      enabled: sessionState.settings.selfCaptureExclusion ?? true,
    });
  } catch (err) {
    console.warn('[Docent] Failed to set initial self-capture exclusion:', err);
  }
} finally {
  document.body.inert = false;
}
renderProjectsList();

// Bring the background Auto-Sync host into agreement with the persisted setting:
// start the ~60s backstop + data-event trigger when Auto-Sync is
// enabled and an endpoint is configured, so triggered cycles run even when the
// window is later closed/minimized. A no-op when Auto-Sync is off.
syncAutoSyncHostState();

// Tell the user, once the panel is up, when their saved projects could not be
// read: where the file was kept, or that nothing will be saved this run.
if (loadProblem) alert(loadProblemMessage(loadProblem));
