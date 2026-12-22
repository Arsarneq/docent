/**
 * Docent — Side Panel
 *
 * Navigation:
 *   view-projects      → list of all projects
 *   view-new-project   → create project form
 *   view-project       → project detail (recording list)
 *   view-new-recording → create recording form
 *   view-recording     → active recording (recording + step list)
 *   view-rerecord      → re-record a single step
 *   view-history       → version history for a step
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): this panel assembles, exports, and dispatches .docent.json sessions; the per-platform schemas are authoritative for field semantics.

import { validateEndpointUrl, buildPayload, sendPayload, DispatchError } from './dispatch.js';
import {
  shouldDispatchButtonBeEnabled,
  getRecordingsWithActiveSteps,
  countActiveSteps,
  buildConfirmationValues,
} from '../shared/lib/send-gate.js';
import { createDispatchCooldown } from '../shared/dispatch-cooldown.js';
import { checkImportFile, importFailureMessage } from '../shared/lib/validate-import.js';
import { parseImportText } from '../shared/lib/import-project.js';
import { loadSyncState, getSettings } from '../shared/sync-store.js';
import {
  testConnection,
  settingsFingerprint,
  connectionStatusLine,
  autoSyncHint,
} from '../shared/connection-test.js';
import {
  deriveIndicators,
  getProjectRowIndicators,
  getRecordingIndicator,
  renderIndicatorBadge,
  renderProjectRowBadge,
  renderWorkflow,
  syncRemovedNotice,
  syncSettledNotice,
  UI_ACTIONS,
  syncSummaryText,
  leftOutText,
  askToKeepSide,
  decisionNotice,
  routeWorkflow,
} from '../shared/sync-conflict-ui.js';
import { resolveActiveSteps } from '../shared/lib/session.js';
import { shownItemDigest } from '../shared/conflict-resolution.js';
import adapter from './adapter-chrome.js';
import { createControlChannelHost } from './control-channel-host.js';
import { createControlExecutor, STORAGE_NOTICES, storageNotice } from './control-commands.js';
import { describeExportGrant } from './control-channel.js';
import { buildOpenProjectExport, exportFileName } from './project-export.js';
import { NOT_ACTIVE_RECORDING } from '../lib/active-recording.js';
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
import { drawCapturedActions, showCapturedCounts } from '../shared/views/captured-actions.js';
import {
  createDocumentDialogs,
  changedMeanwhileText,
  oneLine,
  DELETE_ANSWER,
  RENAME_ANSWER,
} from '../shared/views/dialogs.js';
import {
  addMetadataRow,
  drawMetadataList,
  readMetadataList,
} from '../shared/views/metadata-list.js';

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
const syncLeftOut = $('sync-left-out');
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
const stepList = $('step-list');
const stepCount = $('step-count');

// Re-record
const rerecordBanner = $('rerecord-banner');
const rerecordBannerText = $('rerecord-banner-text');
const btnRerecordCancel = $('btn-rerecord-cancel');

// Storage-quota warning (#127)
const storageQuotaBanner = $('storage-quota-banner');
const storageQuotaBannerText = $('storage-quota-banner-text');
const btnStorageQuotaResume = $('btn-storage-quota-resume');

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

// Reconciliation-policy + Auto-Sync settings. The two Auto-Accept
// toggles set client-local reconciliation policy; the Auto-Sync toggle + the
// Connection_Test flow drive the enable state machine. On the extension the
// background SERVICE WORKER owns the actual trigger — it observes
// the persisted `autoSync` setting via chrome.storage.onChanged and runs the
// `chrome.alarms` + data-event cycle. The panel only SETS policy/state and
// REFLECTS what the SW did (e.g. a 401/403 auto-disable); it never wires
// the trigger itself.
const toggleAutoAcceptUpdates = $('toggle-auto-accept-updates');
const toggleAutoAcceptDeletions = $('toggle-auto-accept-deletions');
const btnTestConnection = $('btn-test-connection');
const settingsConnectionStatus = $('settings-connection-status');
const toggleAutoSync = $('toggle-auto-sync');
const settingsAutoSyncHint = $('settings-auto-sync-hint');
const settingsAutoSyncStatus = $('settings-auto-sync-status');

// Sync resolution workflow view
const syncWorkflowBody = $('sync-workflow-body');
const btnSyncWorkflowBack = $('btn-sync-workflow-back');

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

// ─── State ────────────────────────────────────────────────────────────────────

let activeProject = null;
let activeRecording = null;
let activeSteps = [];
let isRecording = false;
let pendingCount = 0; // actions recorded since last step commit
let commitInProgress = false; // prevents double-commit on rapid clicks
let rerecordLogicalId = null;
let previousRecordingView = null; // tracks pre-rerecord recording state
let dispatchSettings = { endpointUrl: null, apiKey: null };
let dispatchSelection = null; // { recordings: [], totalSteps: number }
const dispatchCooldown = createDispatchCooldown();
let cooldownTimer = null; // setInterval handle while the cooldown counts down
let syncSettings = { serverUrl: null, apiKey: null };
let isSyncing = false;
// Cached durable conflict-handling state (baselines, snapshots, reviews,
// conflicts), loaded from chrome.storage.local via the SyncStore adapter. Used
// to derive the attention indicators on the project/recording rows and to drive
// the resolution workflow. Refreshed after each sync cycle and each resolution.
let syncState = null;
// The unitRef whose resolution workflow is currently open, or null when none.
let workflowUnitRef = null;
// Counts each opening of the workflow view and each Back from it, so an opening
// that waited on the worker draws only if no later opening or Back started.
let workflowOpenings = 0;
// The item that workflow shows, as it was when drawn: a keep is bound to it.
let workflowItem = null;

// The SyncStore seam, read only here: the service worker is the one writer of
// the sync state (extension runtime), and the panel asks it by message to run a
// sync, take a decision or change a sync setting. The shared `loadSyncState`
// normalizes whatever `load()` returns into the full SyncState shape.
const adapterSyncStore = {
  load: () => adapter.loadSyncState(),
};
let recordingMode = 'narration'; // 'narration' or 'simple'

// ─── Messaging ────────────────────────────────────────────────────────────────

function send(message) {
  return adapter.send(message);
}

/**
 * The project and recording this panel shows, as its project- and
 * recording-scoped messages name them: each open panel shows its own, and the
 * worker acts on the ones a message names (extension runtime, Panel protocol).
 */
function shownIds() {
  return {
    project_id: activeProject?.project_id ?? null,
    recording_id: activeRecording?.recording_id ?? null,
  };
}

/** Whether the worker refused a capture message because another panel has the active recording. */
function refusedAsNotActive(response) {
  return response?.ok === false && response.error === NOT_ACTIVE_RECORDING;
}

/**
 * Drop this panel's capture state after the worker refused a capture message:
 * another panel has since opened or created a project or recording, so this
 * panel's recording is no longer the one capture goes to (capture went to the
 * other panel's recording, or stopped with a project opened or created). A
 * re-record under way ends, keeping the narration the person typed; opening
 * the recording again makes it the one capture goes to.
 */
function leaveCapture() {
  isRecording = false;
  if (rerecordLogicalId) {
    const typed = narrationInput.value;
    endRerecord();
    narrationInput.value = typed;
  }
  updateRecordingUI();
  updateCommitButton();
}

/**
 * Tell the person an action the worker did not accept failed, in the panel's
 * one wording for a failed action. Only a click calls it: a control-channel
 * command answers with a fixed text instead (control-channel LC-8).
 */
function alertFailed(action, response, tell = dialogs.alert) {
  tell(`${action} failed: ${response?.error ?? 'unknown error'}`);
}

/**
 * Stop capture for the open recording ahead of another action. The panel's
 * capture state follows only an accepted stop; a refusal because another
 * panel has the active recording drops it.
 */
async function stopCapture() {
  const response = await send({ type: 'RECORDING_STOP', ...shownIds() });
  if (refusedAsNotActive(response)) leaveCapture();
  else if (response?.ok) isRecording = false;
  return response;
}

/** Whether capture runs now: into the recording named, or, with none named, into any. */
async function isCapturing(recording_id) {
  const live = await adapter.loadLiveState();
  return live.recording && (!recording_id || live.activeRecordingId === recording_id);
}

/**
 * Start capture for the open recording after another action. The panel's
 * capture state follows only an accepted start; a refusal because another
 * panel has the active recording drops it. `rerecord` says whether what is
 * captured is a re-record's own.
 */
async function startCapture({ rerecord = rerecordLogicalId !== null } = {}) {
  const response = await send({ type: 'RECORDING_START', ...shownIds(), rerecord });
  if (refusedAsNotActive(response)) leaveCapture();
  else if (response?.ok) isRecording = true;
  return response;
}

/**
 * The worker's answer, or a thrown error carrying its text when it did not
 * accept the message: for the flows that report a failure from one catch.
 */
function accepted(response) {
  if (!response?.ok) throw new Error(response?.error ?? 'unknown error');
  return response;
}

// ─── SW restart recovery ──────────────────────────────────────────────────────
// The captured actions in no step live in chrome.storage.local (writer: the
// service worker, extension runtime ERT-3), so they survive SW suspension. The
// panel reads them there each time they change and shows what it read.
adapter.onCapturedActionsChange(() => showCaptured());

const capturedElements = {
  section: pendingActionsSection,
  list: pendingActionList,
  count: pendingActionCount,
  note: $('pending-actions-note'),
};
// How many of the actions captured into the active recording were there when
// the person opened it here: those, and the waiting ones, were captured earlier.
let thereAtOpening = 0;
let capturedReads = 0;

/**
 * Read the captured actions in no step, and show them: the live list and the
 * commit buttons of the recording in view, and the rows of the project in view.
 * A re-record shows its own; the ones that waited when it began are shown again
 * when it ends. With `opening`, those already there count as captured earlier.
 */
async function showCaptured({ opening = false } = {}) {
  const read = ++capturedReads;
  const { active, captured } = await adapter.loadCapturedActions();
  const shown = captured.get(activeRecording?.recording_id) ?? { waiting: [], now: [] };
  if (opening) thereAtOpening = shown.now.length;
  // A later read is on its way with what is there now.
  if (read !== capturedReads) return;
  // Another panel moved capture on: the re-record is over here, and what it
  // captured waits in the recording with the rest.
  if (rerecordLogicalId !== null && active !== activeRecording?.recording_id) {
    leaveCapture();
    return;
  }
  // The person committed or cleared them, or they wait.
  if (shown.now.length < thereAtOpening) thereAtOpening = 0;
  const own = rerecordLogicalId !== null;
  const actions = own ? shown.now : [...shown.waiting, ...shown.now];
  pendingCount = actions.length;
  drawCapturedActions(capturedElements, actions, own ? 0 : shown.waiting.length + thereAtOpening);
  updateCommitButton();
  showCapturedCounts(
    recordingList,
    new Map([...captured].map(([id, { waiting, now }]) => [id, waiting.length + now.length])),
  );
}

// ─── Storage-quota warning (#127) ──────────────────────────────────────────────
// The service worker pauses capture and publishes a pressure band when
// chrome.storage.local nears its quota; the panel surfaces a non-blocking banner.
// It reflects live state — it clears itself once the user frees space. The
// banner shown is the one for the state's notice code, the code the local
// control channel's status reports (control-commands.js).
const STORAGE_QUOTA_TEXT = {
  [STORAGE_NOTICES.full]:
    'Storage is full — capture stopped. Export or delete a project to free space.',
  [STORAGE_NOTICES.paused]:
    'Storage is almost full — capture paused. Export or delete a project to free space.',
  [STORAGE_NOTICES.stillRecording]:
    'Storage is almost full — still recording. Export or delete a project to free space.',
};
let storageQuota = null; // the state last received, for the channel's status
function renderStorageQuota(state) {
  storageQuota = state ?? null;
  if (!storageQuotaBanner) return;
  const notice = storageNotice(state);
  if (notice === null) {
    storageQuotaBanner.classList.add('hidden');
    return;
  }
  storageQuotaBanner.classList.toggle('exceeded', notice === STORAGE_NOTICES.full);
  storageQuotaBannerText.textContent = STORAGE_QUOTA_TEXT[notice];
  // Offer the override only while auto-paused at the soft warning — the user can
  // choose to keep recording (#127). A hard `exceeded` can't be overridden.
  btnStorageQuotaResume?.classList.toggle('hidden', notice !== STORAGE_NOTICES.paused);
  storageQuotaBanner.classList.remove('hidden');
}
btnStorageQuotaResume?.addEventListener('click', () => send({ type: 'STORAGE_RESUME' }));
adapter.onStorageQuotaChange(renderStorageQuota);
adapter.loadStorageQuota().then(renderStorageQuota);

// ─── Questions and messages ──────────────────────────────────────────────────

// The panel asks in its own dialog: Chrome's can be turned off for the panel.
// Focus goes back where it was; where that has been redrawn, into the view.
const dialogs = createDocumentDialogs(document, { onClosed: () => settleFocus(shownViewKey) });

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
  // Clear recording context when leaving recording views
  if (['projects', 'newProject', 'project', 'newRecording'].includes(viewKey)) {
    activeRecording = null;
  }
  // The recording this view shows, the one a sync locks (sync protocol SP-7).
  adapter.showPanelView(activeRecording?.recording_id ?? null);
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

bcProjects.addEventListener('click', async () => {
  await send({ type: 'RECORDING_STOP', ...shownIds() });
  // A refused stop leaves the capture of another panel running.
  isRecording = await isCapturing();
  // What a re-record captured goes with it, as on Cancel.
  if (rerecordLogicalId) await discardRerecordActions();
  endRerecord();
  activeProject = null;
  activeRecording = null;
  updateRecordingUI();
  await loadProjectsList();
});

bcProject.addEventListener('click', async () => {
  await send({ type: 'RECORDING_STOP', ...shownIds() });
  // A refused stop leaves the capture of another panel running.
  isRecording = await isCapturing();
  // What a re-record captured goes with it, as on Cancel.
  if (rerecordLogicalId) await discardRerecordActions();
  endRerecord();
  activeRecording = null;
  updateRecordingUI();
  await refreshSyncViews();
});

// ─── Projects list ────────────────────────────────────────────────────────────

async function loadProjectsList(tell = dialogs.alert) {
  const response = await send({ type: 'PROJECTS_LIST' });
  if (!response?.ok) {
    alertFailed('Loading projects', response, tell);
    return;
  }
  const held = await heldProjects();
  if (!held?.ok) alertFailed('Loading the badges', held, tell);
  const { projects } = response;
  const indicators = held?.ok ? deriveIndicators(syncState, held.projects) : [];
  projectList.innerHTML = '';
  projectsEmpty.classList.toggle('hidden', projects.length > 0);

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
    // (if it itself needs attention) plus rolled-up recording-conflict /
    // recording-review badges (if any child recording does), deduped to one of
    // each kind. The own badge opens its workflow; a roll-up opens the project.
    attachProjectRowBadges(li, getProjectRowIndicators(indicators, p.project_id));
    projectList.appendChild(li);
  });

  showView('projects');
}

async function openProject(project_id) {
  const response = await send({ type: 'PROJECT_OPEN', project_id });
  if (!response?.ok) {
    // A project deleted in another panel: show the list as it now is.
    alertFailed('Open', response);
    await loadProjectsList();
    return;
  }
  activeProject = response.project;
  activeRecording = null;
  // Opening the project capture goes to leaves it running.
  isRecording = await isCapturing();
  updateRecordingUI();
  renderProjectDetail();
  showView('project');
}

async function deleteProject(project_id, name) {
  if (!(await dialogs.confirm(deleteProjectQuestionText(name), DELETE_ANSWER))) return;
  // Another panel or a sync can change things while the question is open.
  const held = await send({ type: 'PROJECT_GET', project_id });
  if (!held?.ok || held.project.name !== name) {
    await refreshSyncViews();
    dialogs.alert(changedMeanwhileText('project', name));
    return;
  }
  const response = await send({ type: 'PROJECT_DELETE', project_id });
  if (!response?.ok) alertFailed('Delete', response);
  // Deleting the project capture goes to stops it.
  isRecording = await isCapturing();
  updateRecordingUI();
  await loadProjectsList();
  // The row that had focus is gone with the redraw.
  settleFocus('projects');
}

// New project
btnNewProject.addEventListener('click', () => {
  newProjectName.value = '';
  showView('newProject');
});

// Import project
btnImportProject.addEventListener('click', () => importFileInput.click());

importFileInput.addEventListener('change', async () => {
  const file = importFileInput.files[0];
  if (!file) return;
  importFileInput.value = ''; // reset so same file can be re-imported after fix

  let exportData;
  try {
    exportData = parseImportText(await file.text());
  } catch {
    dialogs.alert('Could not read file — make sure it is a valid .docent.json');
    return;
  }

  // Import acceptance (session-format SF-13) before handing it to the service
  // worker for persistence. Reject-but-log: on failure we surface the
  // reason and do not import.
  const [validator, schema] = await Promise.all([adapter.loadValidator(), adapter.loadSchema()]);
  const { accepted, reasons, warnings } = checkImportFile(exportData, { validator, schema });
  for (const warning of warnings) console.warn(`[Docent] Import check degraded: ${warning}`);
  if (!accepted) {
    console.warn('[Docent] Import rejected:', reasons);
    dialogs.alert(importFailureMessage(reasons));
    return;
  }

  const response = await send({ type: 'PROJECT_IMPORT', exportData });
  if (!response?.ok) {
    dialogs.alert(`Import failed: ${response?.error ?? 'unknown error'}`);
    return;
  }

  await loadProjectsList();
});

btnNewProjectCancel.addEventListener('click', () => showView('projects'));

/**
 * The New project action: create the project and show it. Resolves with the
 * worker's response; on a failure the panel is left as it was.
 */
async function createProjectNamed(name) {
  const response = await send({ type: 'PROJECT_CREATE', name });
  if (!response?.ok) return response;
  activeProject = response.project;
  activeRecording = null;
  // A new project has no recording for capture to go to, so capture stops.
  isRecording = await isCapturing();
  updateRecordingUI();
  renderProjectDetail();
  showView('project');
  return response;
}

btnNewProjectCreate.addEventListener('click', async () => {
  const response = await createProjectNamed(newProjectName.value.trim() || 'Untitled Project');
  if (!response?.ok) alertFailed('Create', response);
});

newProjectName.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  // The Enter is this field's alone: focus moves to the next view's control,
  // and the same key must not press that control too (docent#987).
  e.preventDefault();
  btnNewProjectCreate.click();
});

// ─── Project detail ───────────────────────────────────────────────────────────

function renderProjectDetail() {
  projectTitle.textContent = activeProject.name;
  projectTitle.title = 'Click or press Enter to rename';
  projectTitle.style.cursor = 'pointer';
  recordingList.innerHTML = '';

  // Render project metadata
  drawMetadataList(projectMetadataList, activeProject.project_id, activeProject.metadata);

  const recordings = activeProject.recordings ?? [];
  recordingsEmpty.classList.toggle('hidden', recordings.length > 0);

  const htmlItems = renderRecordingListHtml(recordings);
  const indicators = deriveIndicators(syncState, [activeProject]);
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
    // Recording-level attention indicator: always shown when the
    // recording needs attention, regardless of the project-level indicator.
    attachIndicatorBadge(
      li,
      getRecordingIndicator(indicators, activeProject.project_id, r.recording_id),
    );
    recordingList.appendChild(li);
  });
  showCaptured();
  updateDispatchButton();
}

// Inline rename for project title
async function renameProject() {
  const current = activeProject.name;
  const { project_id } = activeProject;
  const next = await dialogs.prompt('Rename project:', current, RENAME_ANSWER);
  if (!next || next.trim() === current) return;
  const response = await send({
    type: 'PROJECT_RENAME',
    project_id,
    name: next.trim(),
  });
  if (!response?.ok) {
    // A project deleted in another panel: show where things now stand.
    alertFailed('Rename', response);
    await refreshSyncViews();
    return;
  }
  // The person can have left the project while the question was open.
  if (activeProject?.project_id !== project_id) return;
  activeProject = response.project;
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

/**
 * The New recording action: create it in the open project and start capture.
 * Resolves with the worker's response; on a failure the panel's project and
 * recording are left as they were, and the stop sent first stands.
 */
async function createRecordingNamed(name) {
  // Stop any in-progress recording before switching recordings
  await stopCapture();
  const response = await send({
    type: 'RECORDING_CREATE',
    project_id: activeProject.project_id,
    name,
  });
  if (!response?.ok) {
    // The stop above stands: show capture as it now is.
    isRecording = await isCapturing(activeRecording?.recording_id);
    updateRecordingUI();
    return response;
  }
  activeProject = response.project;
  activeRecording = response.recording;
  activeSteps = [];
  // An accepted create starts capture for the new recording, unless capture has
  // been stopped or moved on meanwhile.
  isRecording = await isCapturing(activeRecording.recording_id);
  enterRecordingView({ created: true });
  return response;
}

btnNewRecordingCreate.addEventListener('click', async () => {
  const response = await createRecordingNamed(
    newRecordingName.value.trim() || 'Untitled Recording',
  );
  if (!response?.ok) {
    // A project deleted in another panel: show where things now stand.
    alertFailed('Create', response);
    await refreshSyncViews();
  }
});

newRecordingName.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  // The Enter is this field's alone: focus moves to the next view's control,
  // and the same key must not press that control too (docent#987).
  e.preventDefault();
  btnNewRecordingCreate.click();
});

async function openRecording(recording_id) {
  const response = await send({
    type: 'RECORDING_OPEN',
    project_id: activeProject.project_id,
    recording_id,
  });
  if (!response?.ok) {
    // A recording or project deleted in another panel: show the list as it now is.
    alertFailed('Open', response);
    await refreshSyncViews();
    return;
  }
  activeRecording = response.recording;
  activeSteps = response.activeSteps;
  // Opening the recording capture goes to leaves it running.
  isRecording = await isCapturing(recording_id);
  enterRecordingView();
}

async function deleteRecording(recording_id, name) {
  const { project_id } = activeProject;
  const question = `Delete recording "${oneLine(name)}"? This cannot be undone.`;
  if (!(await dialogs.confirm(question, DELETE_ANSWER))) return;
  const held = await send({ type: 'PROJECT_GET', project_id });
  const recording = held?.project?.recordings?.find((r) => r.recording_id === recording_id);
  // Where it is gone, the worker refuses the delete below, and that is told.
  if (recording && recording.name !== name) {
    await refreshSyncViews();
    dialogs.alert(changedMeanwhileText('recording', name));
    return;
  }
  const response = await send({ type: 'RECORDING_DELETE', project_id, recording_id });
  if (!response?.ok) {
    // A recording or project deleted in another panel: show the list as it now is.
    alertFailed('Delete', response);
    await refreshSyncViews();
    return;
  }
  isRecording = await isCapturing();
  activeProject = response.project;
  activeRecording = null;
  updateRecordingUI();
  renderProjectDetail();
  showView('project');
}

// Export project. The build — the project open in this panel, asked for by its
// id and stamped — is shared with the control channel's export
// (project-export.js); the download and the failure dialog are the click's.
function buildExportOfOpenProject() {
  return buildOpenProjectExport({
    project: activeProject,
    send,
    loadSchema: () => adapter.loadSchema(),
  });
}

btnExportProject.addEventListener('click', async () => {
  const built = await buildExportOfOpenProject();
  if (!built.ok) {
    dialogs.alert(`Export failed: ${built.error}`);
    return;
  }
  const blob = new Blob([JSON.stringify(built.document, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = exportFileName(built.project, Date.now());
  a.click();
  URL.revokeObjectURL(url);
});

// Dispatch project
btnDispatchProject.addEventListener('click', () => openDispatchFlow());

function openDispatchFlow() {
  // The recordings with active steps, each annotated with them (shared send-gate.js).
  const recordingsWithSteps = getRecordingsWithActiveSteps(activeProject);

  if (recordingsWithSteps.length === 0) return;

  if (recordingsWithSteps.length === 1) {
    // Skip selector, go directly to confirmation
    showConfirmation(recordingsWithSteps);
    return;
  }

  // Multiple recordings — show selector
  recordingSelectorList.innerHTML = '';

  // "Send all" option at the top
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

  // Individual recordings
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

function enterRecordingView({ created = false } = {}) {
  // A re-record belongs to the recording it was started in (#666).
  endRerecord();
  recordingTitle.textContent = activeRecording.name;
  recordingTitle.title = 'Click or press Enter to rename';
  recordingTitle.style.cursor = 'pointer';
  thereAtOpening = 0;
  showCaptured({ opening: !created });
  // Apply current recording mode visibility
  applyRecordingMode(recordingMode);
  // Render recording metadata
  drawMetadataList(recordingMetadataList, activeRecording.recording_id, activeRecording.metadata);
  updateRecordingUI();
  renderStepList();
  showView('recording');
}

const SVG_PAUSE = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/><rect x="11.5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/></svg>`;
const SVG_RESUME = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 4l10 6-10 6V4z" fill="currentColor"/></svg>`;
const SVG_REC_DOT = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="10" cy="10" r="5" fill="currentColor"/></svg>`;

function updateRecordingUI() {
  if (isRecording) {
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
  const ids = shownIds();
  const next = await dialogs.prompt('Rename recording:', current, RENAME_ANSWER);
  if (!next || next.trim() === current) return;
  const response = await send({
    type: 'RECORDING_RENAME',
    ...ids,
    name: next.trim(),
  });
  if (!response?.ok) {
    alertFailed('Rename', response);
    return;
  }
  // The person can have left the recording while the question was open.
  if (activeRecording?.recording_id !== ids.recording_id) return;
  activeRecording.name = next.trim();
  recordingTitle.textContent = next.trim();
  updateBreadcrumb('recording');
}

recordingTitle.addEventListener('click', renameRecording);
recordingTitle.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  renameRecording();
});

/**
 * The Pause / Resume action: stop or start capture for the open recording.
 * Resolves with the worker's response. The panel's capture state follows only
 * an accepted change; a refusal because another panel has the active
 * recording drops it.
 */
async function setCapturing(on) {
  const rerecord = rerecordLogicalId !== null;
  const response = on
    ? await send({ type: 'RECORDING_START', ...shownIds(), rerecord })
    : await send({ type: 'RECORDING_STOP', ...shownIds() });
  if (refusedAsNotActive(response)) {
    leaveCapture();
    return response;
  }
  if (response?.ok) isRecording = on;
  updateRecordingUI();
  return response;
}

btnToggleRecording.addEventListener('click', async () => {
  const on = !isRecording;
  const response = await setCapturing(on);
  if (!response?.ok) alertFailed(on ? 'Resume' : 'Pause', response);
});

// ─── Step narration ───────────────────────────────────────────────────────────

narrationInput.addEventListener('input', () => {
  updateCommitButton();
});

function updateCommitButton() {
  // Narration mode: need text + pending actions
  btnCommitStep.disabled = narrationInput.value.trim().length === 0 || pendingCount === 0;
  // Simple mode: only need pending actions (no text required)
  btnCommitStepSimple.disabled = pendingCount === 0;
}

btnCommitStep.addEventListener('click', () =>
  commitStep(narrationInput, 'typed', rerecordLogicalId),
);

/** The Clear action: discard the recording's actions in no step, or a re-record's own. */
async function clearStep() {
  const rerecord = rerecordLogicalId !== null;
  const response = await send({ type: 'RECORDING_CLEAR', ...shownIds(), rerecord });
  if (!response?.ok) {
    if (refusedAsNotActive(response)) leaveCapture();
    alertFailed('Clear', response);
    return;
  }
  await showCaptured();
}

/** Ask, and clear only if the recording asked about is still the one shown. */
async function askThenClearStep() {
  const recording_id = activeRecording?.recording_id;
  const question = 'Clear all recorded actions for this step?';
  if (!(await dialogs.confirm(question, { okLabel: 'Clear', danger: true }))) return;
  if (activeRecording?.recording_id !== recording_id) return;
  await clearStep();
}

btnClearStep.addEventListener('click', async () => {
  await askThenClearStep();
});

// ─── Simple mode handlers ─────────────────────────────────────────────────────

stepTypeRadios.forEach((radio) => {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    expectGroup.classList.toggle('hidden', radio.value !== 'validation');
  });
});

btnCommitStepSimple.addEventListener('click', () => commitStepSimple(rerecordLogicalId));

btnClearStepSimple.addEventListener('click', async () => {
  await askThenClearStep();
});

async function commitStepSimple(logicalId) {
  if (commitInProgress || rerecordOpening) return;
  commitInProgress = true;
  try {
    const stepType = document.querySelector('input[name="step-type"]:checked')?.value ?? 'action';
    const expect =
      stepType === 'validation'
        ? (document.querySelector('input[name="step-expect"]:checked')?.value ?? 'present')
        : undefined;

    const payload = { step_type: stepType, logical_id: logicalId ?? undefined };
    if (expect) payload.expect = expect;
    const response = await submitStepCommit(payload);
    tellCommitOutcome(response);
    if (response?.ok) focusNextStepStart(btnCommitStepSimple);
  } finally {
    commitInProgress = false;
  }
}

/**
 * The Done this step action, shared by both step-context modes and the local
 * control channel: pause capture around the commit, send it, and bring the step
 * list and the re-record state up to date. Resolves with the worker's response.
 * The caller holds `commitInProgress`.
 */
async function submitStepCommit(payload) {
  const wasRecording = isRecording;
  const recordingAtStart = activeRecording;

  if (isRecording) await stopCapture();

  const response = await send({ type: 'STEP_COMMIT', ...shownIds(), ...payload });
  if (refusedAsNotActive(response)) {
    // Capture goes to another panel's recording: nothing to resume here.
    leaveCapture();
    return response;
  }

  if (response?.ok) {
    activeSteps = response.activeSteps;
    renderStepList();
    // Clear re-record state if active
    if (rerecordLogicalId) {
      rerecordLogicalId = null;
      rerecordBanner.classList.add('hidden');
      previousRecordingView = null;
    }
    await showCaptured();
  }

  // Capture resumes only for the recording the commit was made in: a person
  // who left it meanwhile has stopped capture, and it stays stopped. A resume
  // the worker refuses rides on the commit's response for the click to tell.
  let resumed = null;
  if (wasRecording && activeRecording === recordingAtStart) resumed = await startCapture();
  updateRecordingUI();
  return resumed && !resumed.ok ? { ...response, resumeRefused: resumed } : response;
}

// ─── Recording mode ───────────────────────────────────────────────────────────

function applyRecordingMode(mode) {
  recordingMode = mode;
  narrationModeBox.classList.toggle('hidden', mode !== 'narration');
  simpleModeBox.classList.toggle('hidden', mode !== 'simple');
}

async function loadRecordingMode() {
  const mode = await adapter.loadRecordingMode();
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
    await adapter.saveRecordingMode(radio.value);
  });
});

/** Tell the person a commit, or the resume after it, the worker did not accept. */
function tellCommitOutcome(response) {
  if (!response?.ok) alertFailed('Commit', response);
  else if (response.resumeRefused) alertFailed('Resume', response.resumeRefused);
}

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
  if (commitInProgress || rerecordOpening) return;
  commitInProgress = true;
  try {
    const narration = inputEl.value.trim();
    if (!narration) return;

    const response = await submitStepCommit({
      narration,
      narration_source: source,
      logical_id: logicalId ?? undefined,
    });
    tellCommitOutcome(response);

    if (response?.ok) {
      inputEl.value = '';
      if (inputEl === narrationInput) btnCommitStep.disabled = true;
      focusNextStepStart(btnCommitStep);
    }
  } finally {
    commitInProgress = false;
  }
}

// ─── Step list ────────────────────────────────────────────────────────────────

function renderStepList() {
  stepList.innerHTML = '';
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

    stepList.appendChild(li);
  });
}

// ─── Re-record ────────────────────────────────────────────────────────────────

// A re-record is being opened: a second press, or a commit, waits for the next one.
let rerecordOpening = false;

async function openRerecord(step) {
  // A commit under way finishes first; it would clear the re-record it lands in.
  if (commitInProgress || rerecordOpening) return;
  rerecordOpening = true;
  try {
    // Another step's re-record is cancelled for this one, and capture was as it
    // was before that one.
    const another = rerecordLogicalId !== null;
    const wasRecording = another ? previousRecordingView : isRecording;
    if (isRecording) await stopCapture();
    if (another) await discardRerecordActions();
    rerecordLogicalId = step.logical_id;
    previousRecordingView = wasRecording;
    // The actions captured for the next step wait while the step is redone.
    const setAside = await send({ type: 'RECORDING_SET_ASIDE', ...shownIds() });
    if (!setAside?.ok) {
      failRerecord(setAside);
      return;
    }
    await showCaptured();

    // Show re-record banner
    rerecordBanner.classList.remove('hidden');
    rerecordBannerText.textContent = `Re-recording: ${step.narration || step.step_type || 'step'}`;

    // Pre-fill narration if in narration mode
    if (recordingMode === 'narration' && step.narration) {
      narrationInput.value = step.narration;
    }

    const started = await startCapture();
    if (!started?.ok) {
      failRerecord(started);
      return;
    }
    updateRecordingUI();
    updateCommitButton();
  } finally {
    rerecordOpening = false;
  }
}

/** End a re-record the worker did not let start, and tell the person. */
function failRerecord(response) {
  if (refusedAsNotActive(response)) leaveCapture();
  else {
    const typed = narrationInput.value;
    endRerecord();
    narrationInput.value = typed;
    updateRecordingUI();
    updateCommitButton();
  }
  alertFailed('Re-record', response);
}

/**
 * End a re-record without committing it: the logical id it would have reused
 * is dropped, the banner hidden, the narration field reset, and the actions
 * that waited meanwhile shown again.
 * Cancel uses it, and so do the breadcrumbs and every entry into a recording
 * (#666), so a re-record never carries over into another recording.
 */
function endRerecord() {
  rerecordLogicalId = null;
  previousRecordingView = null;
  rerecordBanner.classList.add('hidden');
  narrationInput.value = '';
  showCaptured();
}

/**
 * Discard what a re-record captured, which belongs to the step it targeted.
 * Sent after any stop the caller makes, so the typing that stop ends is
 * discarded too. A refusal because another panel has the active recording
 * leaves this panel's capture, as Clear does.
 */
async function discardRerecordActions() {
  const cleared = await send({ type: 'RECORDING_CLEAR', ...shownIds(), rerecord: true });
  if (refusedAsNotActive(cleared)) leaveCapture();
}

btnRerecordCancel.addEventListener('click', async () => {
  // Restore recording state to what it was before entering re-record. The
  // capture is stopped first in every case: the stop ends typing still open in
  // its field, so the discard below takes it with the re-record (#980). A
  // capture that was running before the re-record then runs again, before the
  // re-record ends: while it is open, a program driving the panel is refused,
  // so none acts between the stop and the start.
  const resume = previousRecordingView && isRecording;
  const stopped = await stopCapture();
  await discardRerecordActions();
  const resumed = resume && stopped?.ok ? await startCapture({ rerecord: false }) : null;
  endRerecord();
  settleFocus('recording');
  updateRecordingUI();
  updateCommitButton();
  if (resumed && !resumed.ok) alertFailed('Resume', resumed);
});

// The commit buttons (both narration and simple mode) already pass
// rerecordLogicalId when it's set. After commit, hide the banner.
// We hook into the existing commitStep/commitStepSimple flow by
// clearing rerecordLogicalId after successful commit in those functions.

// ─── History ──────────────────────────────────────────────────────────────────

async function openHistory(logical_id) {
  const response = await send({ type: 'PROJECT_GET', project_id: activeProject?.project_id });
  if (!response?.ok) {
    alertFailed('History', response);
    return;
  }
  const recording = response.project.recordings?.find(
    (r) => r.recording_id === activeRecording?.recording_id,
  );
  if (!recording) {
    alertFailed('History', { error: 'Recording not found' });
    return;
  }

  const versions = recording.steps
    .filter((s) => s.logical_id === logical_id)
    .sort((a, b) => (a.uuid > b.uuid ? -1 : 1));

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
  const ids = shownIds();
  const shown = activeSteps.find((s) => s.logical_id === logical_id)?.uuid;
  if (!(await dialogs.confirm('Delete this step? History will be preserved.', DELETE_ANSWER)))
    return;
  // The step asked about: still in this recording, in the version shown.
  const held = await send({ type: 'PROJECT_GET', project_id: ids.project_id });
  const recording = held?.project?.recordings?.find((r) => r.recording_id === ids.recording_id);
  const now = recording && resolveActiveSteps(recording).find((s) => s.logical_id === logical_id);
  if (recording && now?.uuid !== shown) {
    // Redrawn in place: capture may be running into this recording.
    await refreshViewAfterSync(dialogs.notice);
    dialogs.alert(changedMeanwhileText('step'));
    return;
  }
  const response = await send({ type: 'STEP_DELETE', ...ids, logical_id });
  if (!response?.ok) {
    alertFailed('Delete', response);
    return;
  }
  activeSteps = response.activeSteps;
  renderStepList();
  settleFocus('recording');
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
  const items = [...stepList.querySelectorAll('.step-item')];
  const srcIdx = items.indexOf(dragSrc);
  const dstIdx = items.indexOf(this);
  if (srcIdx < dstIdx) stepList.insertBefore(dragSrc, this.nextSibling);
  else stepList.insertBefore(dragSrc, this);
}

async function onDragEnd() {
  document
    .querySelectorAll('.step-item')
    .forEach((el) => el.classList.remove('dragging', 'drag-over'));
  // Only persist if the order actually changed
  const currentIds = [...stepList.querySelectorAll('.step-item')].map((el) => el.dataset.logical);
  const originalIds = activeSteps.map((s) => s.logical_id);
  const changed = currentIds.some((id, i) => id !== originalIds[i]);
  if (changed) await persistReorder();
}

async function persistReorder(orderedIds = currentStepOrder()) {
  const response = await send({
    type: 'STEPS_REORDER',
    ...shownIds(),
    orderedLogicalIds: orderedIds,
  });
  if (response?.ok) activeSteps = response.activeSteps;
  // On a failure the list goes back to the order the steps still have.
  renderStepList();
  if (!response?.ok) alertFailed('Reorder', response);
  return Boolean(response?.ok);
}

function currentStepOrder() {
  return [...stepList.querySelectorAll('.step-item')].map((el) => el.dataset.logical);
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
  stepList
    .querySelector(`.step-item[data-logical="${CSS.escape(logicalId)}"] .step-narration`)
    ?.focus();
}

// ─── Theme ────────────────────────────────────────────────────────────────────

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme ?? 'auto');
}

async function loadTheme() {
  const theme = await adapter.loadTheme();
  applyTheme(theme);
  themeRadios.forEach((r) => {
    r.checked = r.value === theme;
  });
}

themeRadios.forEach((radio) => {
  radio.addEventListener('change', async () => {
    if (!radio.checked) return;
    applyTheme(radio.value);
    await adapter.saveTheme(radio.value);
  });
});

// ─── Settings view ────────────────────────────────────────────────────────────

let settingsReturnView = 'projects';

// ─── Dispatch settings ────────────────────────────────────────────────────────

async function loadAndPopulateDispatchSettings() {
  dispatchSettings = await adapter.loadSettings();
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
  try {
    await adapter.saveSettings(url, apiKey);
    dispatchSettings = await adapter.loadSettings();
    updateDispatchButton();
  } catch (err) {
    settingsEndpointError.textContent = err.message;
    settingsEndpointError.classList.remove('hidden');
  }
});

function updateDispatchButton() {
  if (!dispatchSettings.endpointUrl) {
    btnDispatchProject.disabled = true;
    btnDispatchProject.title = 'Configure an endpoint in Settings to enable dispatch';
    return;
  }
  // Post-send cooldown: hold the button disabled briefly after a send to
  // guard against rapid re-dispatch, counting down a remaining-seconds hint.
  const cooldownRemaining = dispatchCooldown.remainingMs();
  if (cooldownRemaining > 0) {
    btnDispatchProject.disabled = true;
    btnDispatchProject.title = `Just sent — wait ${Math.ceil(cooldownRemaining / 1000)}s before sending again`;
    scheduleCooldownRefresh();
    return;
  }

  // The endpoint is set here, so this is whether any recording has active steps.
  const enabled = shouldDispatchButtonBeEnabled(dispatchSettings, activeProject);
  btnDispatchProject.disabled = !enabled;
  btnDispatchProject.title = enabled ? '' : 'No recordings with active steps';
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
  syncSettings = await adapter.loadSyncSettings();
  settingsSyncUrl.value = syncSettings.serverUrl ?? '';
  settingsSyncApiKey.value = syncSettings.apiKey ?? '';
  settingsSyncError.textContent = '';
  settingsSyncError.classList.add('hidden');
  // Refresh the durable state so the policy toggles, the Connection_Test status,
  // and the Auto-Sync enable state reflect the latest persisted settings —
  // including any background auto-disable the service worker performed after a
  // 401/403.
  syncState = await loadSyncState(adapterSyncStore);
  updateAutoSyncControls();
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
    // Fingerprint the server settings BEFORE and AFTER the save so we can tell
    // whether the endpoint or API key actually changed. The fingerprint
    // is computed over the PLAINTEXT key the panel holds in memory, never the
    // at-rest envelope, so a restart that re-encrypts the secret does not read
    // as a change.
    const prevFingerprint = settingsFingerprint(syncSettings.serverUrl, syncSettings.apiKey);
    await adapter.saveSyncSettings(url, apiKey);
    syncSettings = await adapter.loadSyncSettings();
    const nextFingerprint = settingsFingerprint(syncSettings.serverUrl, syncSettings.apiKey);

    // when a server setting changes, invalidate the prior Connection_Test
    // and disable Auto-Sync until a fresh test passes. Persisting `autoSync:false`
    // is what the service worker observes (via chrome.storage.onChanged) to tear
    // its background trigger down. When the settings are unchanged the
    // prior passing test still applies, so nothing is invalidated.
    if (nextFingerprint !== prevFingerprint) {
      await persistSettings({
        autoSync: false,
        connectionTest: null,
        testedSettingsFingerprint: null,
      });
    }
    updateSyncButton();
    updateAutoSyncControls();
  } catch (err) {
    settingsSyncError.textContent = err.message;
    settingsSyncError.classList.remove('hidden');
  }
});

// ─── Reconciliation-policy + Auto-Sync settings state machine ──────

// True while a Connection_Test request is in flight, so the test button stays
// disabled and the status line reads "Testing…" until it resolves.
let connectionTestInFlight = false;

/**
 * Change reconciliation/Auto-Sync settings: the service worker writes the
 * patch into the durable SyncState (`SYNC_SETTINGS_SET`), as the one writer
 * of the sync state, and the panel then reads the state back into its cached
 * `syncState`. Settings live ONLY in the SyncStore and are never transmitted
 * to the Sync_Server.
 *
 * @param {Partial<import('../shared/sync-types.js').ReconciliationSettings>} patch
 * @returns {Promise<void>}
 */
async function persistSettings(patch) {
  accepted(await send({ type: 'SYNC_SETTINGS_SET', patch }));
  syncState = await loadSyncState(adapterSyncStore);
}

/**
 * Read whether Auto-Sync is currently enabled from the persisted settings.
 * Tolerates a never-persisted state (defaults OFF).
 *
 * @returns {boolean}
 */
function isAutoSyncEnabled() {
  return getSettings(syncState).autoSync === true;
}

/**
 * The enable rule for Auto-Sync: it can be turned on ONLY when
 * an endpoint is configured AND a Connection_Test has PASSED for the CURRENT
 * server settings. "For the current settings" is enforced by comparing the
 * stored `testedSettingsFingerprint` to the fingerprint of the settings the
 * panel holds now, so changing the endpoint/API key (which changes the
 * fingerprint) makes a prior pass no longer count.
 *
 * @returns {boolean}
 */
function canEnableAutoSync() {
  if (!syncSettings.serverUrl) return false; // endpoint must be present
  const settings = getSettings(syncState);
  return (
    settings.connectionTest === 'pass' &&
    settings.testedSettingsFingerprint ===
      settingsFingerprint(syncSettings.serverUrl, syncSettings.apiKey)
  );
}

// Auto-Accept policy toggles: plain client-local booleans that
// the orchestrator reads to decide auto-apply-vs-defer. Changing one only
// affects the next sync cycle; it never retroactively resolves items.
toggleAutoAcceptUpdates.addEventListener('change', async () => {
  await persistSettings({ autoAcceptUpdates: toggleAutoAcceptUpdates.checked });
});

toggleAutoAcceptDeletions.addEventListener('change', async () => {
  await persistSettings({ autoAcceptDeletions: toggleAutoAcceptDeletions.checked });
});

// Connection_Test: issue GET /projects against the configured
// server and record the outcome (pass / auth / unreachable) plus the fingerprint
// of the settings it was taken against, so the enable rule can confirm a pass
// applies to the CURRENT settings.
btnTestConnection.addEventListener('click', async () => {
  if (connectionTestInFlight) return;
  // Defensive: the enable rule checks endpoint-present before a test is invoked,
  // and the button is disabled without one — but guard anyway.
  if (!syncSettings.serverUrl) return;

  connectionTestInFlight = true;
  settingsConnectionStatus.classList.remove('hidden', 'is-ok', 'is-error');
  settingsConnectionStatus.textContent = 'Testing…';
  btnTestConnection.disabled = true;

  try {
    const fingerprint = settingsFingerprint(syncSettings.serverUrl, syncSettings.apiKey);
    const { reason } = await testConnection(syncSettings.serverUrl, syncSettings.apiKey);
    // Record the outcome and the fingerprint it was taken against. A failing
    // result is stored too (with its fingerprint) so the status line can show
    // why and the enable rule keeps Auto-Sync off until a pass.
    await persistSettings({ connectionTest: reason, testedSettingsFingerprint: fingerprint });
  } catch {
    // testConnection itself classifies network failures as 'unreachable' and
    // never throws; this is a last-resort guard so the UI never wedges.
    await persistSettings({ connectionTest: 'unreachable' });
  } finally {
    connectionTestInFlight = false;
    updateAutoSyncControls();
  }
});

// Auto-Sync toggle. The panel only SETS the persisted `autoSync` value;
// the background service worker observes it via chrome.storage.onChanged and
// owns the `chrome.alarms` + data-event trigger. Enabling is gated
// by the enable rule; a refused enable snaps the checkbox back off.
toggleAutoSync.addEventListener('change', async () => {
  if (toggleAutoSync.checked) {
    if (!canEnableAutoSync()) {
      toggleAutoSync.checked = false; // not enableable yet
      updateAutoSyncControls();
      return;
    }
    await persistSettings({ autoSync: true });
  } else {
    await persistSettings({ autoSync: false });
  }
  updateAutoSyncControls();
  updateSyncButton();
});

/**
 * Render the Connection_Test status line for the CURRENT server settings. A
 * stored result taken against different settings (a stale fingerprint) reads as
 * "not tested" and is hidden, so the line never implies a pass for settings the
 * user has since changed.
 *
 * @param {import('../shared/sync-types.js').ReconciliationSettings} settings
 * @returns {void}
 */
function renderConnectionStatus(settings) {
  const el = settingsConnectionStatus;
  if (connectionTestInFlight) return; // leave the "Testing…" text in place
  const line = connectionStatusLine(settings, syncSettings.serverUrl, syncSettings.apiKey);
  el.classList.remove('is-ok', 'is-error');
  el.classList.toggle('hidden', !line);
  el.textContent = line?.text ?? '';
  if (line) el.classList.add(line.tone === 'ok' ? 'is-ok' : 'is-error');
}

/**
 * Render the helper line under the Auto-Sync toggle. When Auto-Sync is active or
 * already enableable nothing is shown; otherwise it explains what is missing —
 * an endpoint, a passing test, or a re-test after the service worker auto-
 * disabled Auto-Sync on a 401/403.
 *
 * @param {import('../shared/sync-types.js').ReconciliationSettings} settings
 * @param {boolean} active
 * @param {boolean} enableable
 * @returns {void}
 */
function renderAutoSyncHint(settings, active, enableable) {
  const el = settingsAutoSyncHint;
  const hint = autoSyncHint(settings, { hasServer: !!syncSettings.serverUrl, active, enableable });
  el.classList.toggle('is-error', !!hint?.isError);
  el.classList.toggle('hidden', !hint);
  el.textContent = hint?.text ?? '';
}

/**
 * Bring the reconciliation-policy toggles, the Connection_Test status, the
 * Auto-Sync toggle/hint, and the "Auto-sync active" indicator into agreement
 * with the persisted settings. Safe to call any
 * time; it only reads `syncState` and `syncSettings` and mutates the Settings
 * DOM. The manual Sync button's visibility is owned by {@link updateSyncButton}.
 *
 * @returns {void}
 */
function updateAutoSyncControls() {
  const settings = getSettings(syncState);

  // Reconciliation-policy toggles.
  toggleAutoAcceptUpdates.checked = settings.autoAcceptUpdates === true;
  toggleAutoAcceptDeletions.checked = settings.autoAcceptDeletions === true;

  const active = settings.autoSync === true;
  const enableable = canEnableAutoSync();

  // The Auto-Sync toggle reflects the persisted value and is interactive only
  // when it can be turned on (enable rule met) OR it is already on (so it can be
  // turned off); otherwise it is disabled and not enableable.
  toggleAutoSync.checked = active;
  toggleAutoSync.disabled = !active && !enableable;

  renderConnectionStatus(settings);
  renderAutoSyncHint(settings, active, enableable);

  // "Auto-sync active" status indicator, shown only while active.
  settingsAutoSyncStatus.classList.toggle('hidden', !active);

  // The Connection_Test button is meaningful only with an endpoint configured.
  btnTestConnection.disabled = !syncSettings.serverUrl || connectionTestInFlight;
}

function updateSyncButton() {
  // while Auto-Sync is active, hide the manual Sync button entirely and
  // provide no manual force-sync affordance (the ~60s service-worker backstop
  // makes one unnecessary). When Auto-Sync is OFF, show it and gate on an
  // endpoint being configured and no sync already in flight.
  const active = isAutoSyncEnabled();
  btnSync.classList.toggle('hidden', active);
  btnSync.disabled = active || !syncSettings.serverUrl || isSyncing;
  showLeftOut();
}

/**
 * Say above the projects what the last sync left out, after an automatic sync
 * as after one the person asked for (sync protocol SP-7). Nothing without a
 * sync server, as no later sync would take it.
 */
function showLeftOut() {
  const text = syncSettings.serverUrl ? leftOutText(syncState?.leftOut) : '';
  // Written only when it changes, so a screen reader reads it once.
  if (syncLeftOut.textContent === text) return;
  syncLeftOut.textContent = text;
  syncLeftOut.classList.toggle('hidden', !text);
}

// Reflect background changes the service worker made to the durable SyncState:
// a background Auto-Sync cycle may have recorded new Review/Conflict
// items, or auto-disabled Auto-Sync after a 401/403. Refresh the cached
// state and keep the manual Sync button + (when open) the Settings controls in
// agreement, without yanking the user out of whatever view they are in.
adapter.onSyncStateChange(async () => {
  syncState = await loadSyncState(adapterSyncStore);
  updateSyncButton();
  if (!views.settings.classList.contains('hidden')) {
    updateAutoSyncControls();
  }
});

// A sync cycle the worker ran has ended, automatic or another panel's: look
// again at what this panel shows, as after a sync it asked for itself. A sync
// of its own in flight does that when it ends. Notices are taken one at a time.
let syncCycleEnd = Promise.resolve();
// The cycles this panel asked for: their notice is not taken, as the panel
// looks again when its own SYNC_RUN is answered.
const ownCycles = new Set();
adapter.onSyncCycleEnd((cycle) => {
  if (cycle && ownCycles.delete(cycle)) return;
  syncCycleEnd = syncCycleEnd
    .then(async () => {
      if (isSyncing) return;
      syncState = await loadSyncState(adapterSyncStore);
      updateSyncButton();
      // Nothing here was asked for: tell without taking focus.
      await refreshViewAfterSync(dialogs.notice);
    })
    .catch((err) => console.error('[Docent] Refresh after a sync failed', err));
});

btnSync.addEventListener('click', () => handleSync());

async function handleSync() {
  if (isSyncing) return;
  isSyncing = true;
  updateSyncButton();
  btnSync.textContent = 'Syncing…';

  try {
    // The service worker runs the cycle, the one every sync runs: it reads the
    // projects, the live-work state and the sync state as they stand in the
    // cycle's reconcile step, and takes the merge in there (sync protocol
    // SP-6). The id marks the notice of this cycle's end as this panel's own.
    const cycle = crypto.randomUUID();
    ownCycles.add(cycle);
    const { result } = accepted(await send({ type: 'SYNC_RUN', cycle }));

    // Refresh the cached conflict-handling state so the indicators and the
    // resolution workflow reflect what the cycle just recorded.
    syncState = await loadSyncState(adapterSyncStore);

    // Show summary
    dialogs.alert(syncSummaryText(result));

    // The person may have moved on while the sync ran.
    await refreshViewAfterSync();
  } catch (err) {
    dialogs.alert(`Sync failed: ${err.message}`);
  } finally {
    isSyncing = false;
    btnSync.textContent = 'Sync';
    updateSyncButton();
  }
}

// ─── Sync attention indicators & resolution workflow ─────────────────────────

/**
 * Attach a rendered attention badge to a card-item row, wiring its activation to
 * open the resolution workflow for that Unit. A null indicator (the Unit
 * does not need attention) attaches nothing.
 *
 * @param {HTMLElement} li - the card-item `<li>` produced by the shared renderer
 * @param {import('../shared/sync-conflict-ui.js').AttentionIndicator|null} indicator
 */
function attachIndicatorBadge(li, indicator) {
  if (!indicator) return;
  const html = renderIndicatorBadge(indicator);
  if (!html) return;
  const wrapper = document.createElement('template');
  wrapper.innerHTML = html.trim();
  const badge = wrapper.content.firstChild;
  badge.addEventListener('click', (e) => {
    // Don't let the badge click also trigger the row's open handler.
    e.stopPropagation();
    openWorkflow(indicator.unitRef);
  });
  // Place the badge in the row's main column so it reads with the name/meta.
  const main = li.querySelector('.card-item-main') ?? li;
  main.appendChild(badge);
}

/**
 * Attach the project-ROW attention badges to a project row. Renders
 * each {@link ProjectRowBadge} from {@link getProjectRowIndicators} and wires its
 * activation by scope: the project Unit's OWN badge opens that Unit's resolution
 * workflow (`open-workflow`); a rolled-up recordings badge opens the
 * project so its per-recording badges become visible (`open-project`).
 *
 * @param {HTMLElement} li - the project card-item `<li>`
 * @param {import('../shared/sync-conflict-ui.js').ProjectRowBadge[]} badges
 */
function attachProjectRowBadges(li, badges) {
  if (!badges || badges.length === 0) return;
  const main = li.querySelector('.card-item-main') ?? li;
  for (const badgeData of badges) {
    const html = renderProjectRowBadge(badgeData);
    if (!html) continue;
    const wrapper = document.createElement('template');
    wrapper.innerHTML = html.trim();
    const badge = wrapper.content.firstChild;
    badge.addEventListener('click', (e) => {
      // Don't let the badge click also trigger the row's open handler.
      e.stopPropagation();
      if (badge.dataset.action === UI_ACTIONS.OPEN_PROJECT) {
        openProject(badge.dataset.projectId);
      } else {
        openWorkflow(badge.dataset.unitRef);
      }
    });
    main.appendChild(badge);
  }
}

/**
 * Open the resolution workflow for a Unit. Renders the shared
 * workflow (a Review's accept/decline view or a Conflict's local-vs-incoming
 * chooser), wires the action buttons, and shows the workflow view. The
 * wrong-interface guard lives in the shared `renderWorkflow`/`resolveConflict`,
 * so the panel always opens whichever interface the item actually needs.
 *
 * @param {string} unitRef
 * @param {('review'|'conflict')} [requestedKind]
 * @param {(text: string) => void} [tell] - says that the item could not be loaded
 * @returns {Promise<boolean|void>} false when the item could not be loaded
 */
async function openWorkflow(unitRef, requestedKind, tell = dialogs.alert) {
  const opening = ++workflowOpenings;
  const held = await heldProjects();
  // A later opening, or Back, started while this one waited: it decides the view.
  if (opening !== workflowOpenings) return;
  if (!held?.ok) {
    alertFailed('Loading the item', held, tell);
    return false;
  }
  const { projects } = held;
  const { kind, html } = renderWorkflow(syncState, unitRef, requestedKind, projects);
  if (kind === null) {
    // Nothing to resolve (already resolved elsewhere) — just refresh the lists.
    refreshSyncViews();
    return;
  }
  workflowUnitRef = unitRef;
  // The item this view shows: a choice taken here is bound to it (SP-16).
  workflowItem = routeWorkflow(syncState, unitRef, requestedKind, projects).item;
  syncWorkflowBody.innerHTML = html;
  wireWorkflowActions();
  showView('syncWorkflow');
}

/**
 * The worker's answer with the projects held here, which the badges in the
 * projects list and the resolution views read this device's side from (sync
 * protocol SP-16). It is asked for each time, not read from the rows this panel
 * drew: another panel can change or delete a project after the rows were drawn.
 * Where it fails, nothing is drawn from what the last cycle recorded.
 *
 * @returns {Promise<{ok: boolean, projects?: object[], error?: string}>}
 */
async function heldProjects() {
  try {
    return await send({ type: 'PROJECTS_GET_ALL' });
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Wire the `[data-action]` controls the shared workflow rendered.
 * Each handler calls the shared resolution function, persists the mutated state
 * through the SyncStore, refreshes the cached state, and re-renders.
 */
function wireWorkflowActions() {
  const handlers = {
    [UI_ACTIONS.ACCEPT_REVIEW]: (ref) => decideReview(ref, 'accept'),
    [UI_ACTIONS.DECLINE_REVIEW]: (ref) => decideReview(ref, 'decline'),
    [UI_ACTIONS.RESOLVE_KEEP_LOCAL]: (ref) => resolveConflictSide(ref, 'local'),
    [UI_ACTIONS.RESOLVE_KEEP_INCOMING]: (ref) => resolveConflictSide(ref, 'incoming'),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    syncWorkflowBody.querySelectorAll(`[data-action="${action}"]`).forEach((btn) => {
      btn.addEventListener('click', () => handler(btn.dataset.unitRef ?? workflowUnitRef));
    });
  }
}

/**
 * Accept or decline a Review, bound to the version this view showed (sync
 * protocol SP-16).
 *
 * @param {string} unitRef
 * @param {'accept'|'decline'} action
 */
async function decideReview(unitRef, action) {
  const item = workflowItem?.unitRef === unitRef ? workflowItem : null;
  if (!item) {
    refreshSyncViews();
    return;
  }
  await runResolution({ action, unitRef, shown: shownItemDigest(item) });
}

/**
 * Resolve a Conflict by keeping one side. The worker translates the keep choice
 * into an explicit append-only resolved state with the shared
 * `buildResolvedState` and applies it via `resolveConflict`. A choice that
 * discards the other version of step records asks first, through the shared
 * `askToKeepSide` the desktop panel uses too, and sends the records the person
 * confirmed with the conflict as this view showed it (sync protocol SP-16).
 *
 * @param {string} unitRef
 * @param {'local'|'incoming'} side
 */
async function resolveConflictSide(unitRef, side) {
  const item = workflowItem?.unitRef === unitRef ? workflowItem : null;
  if (!item) {
    refreshSyncViews();
    return;
  }
  const decision = await askToKeepSide(item, side, (question) =>
    dialogs.confirm(question, { okLabel: 'Keep', danger: true }),
  );
  if (!decision) return;
  runResolution({
    action: 'resolve',
    unitRef,
    side,
    discard: decision.discardOtherVersions,
    shown: decision.shown,
  });
}

/**
 * Ask the service worker to take a decision on a review or conflict, refresh
 * the cached sync state, and re-render. The worker applies the shared
 * resolution function to its projects and writes the sync state, as the one
 * writer of both. A decision it could not apply (the item is gone, needs the
 * other interface, changed after this view showed it, or would discard a step
 * version the person did not confirm) leaves the item, says so unless the item
 * is gone, and the workflow is redrawn.
 *
 * @param {{ action: 'accept'|'decline'|'resolve', unitRef: string, side?: 'local'|'incoming', discard?: string[], shown?: string }} decision
 */
async function runResolution(decision) {
  try {
    const response = accepted(await send({ type: 'SYNC_DECIDE', ...decision }));
    syncState = await loadSyncState(adapterSyncStore);
    if (!response.applied) {
      const notice = decisionNotice(response.reason);
      if (notice) dialogs.alert(notice);
      await openWorkflow(response.unitRef ?? workflowUnitRef, response.kind ?? undefined);
      return;
    }
    workflowUnitRef = null;
    await refreshSyncViews();
  } catch (err) {
    dialogs.alert(`Could not resolve: ${err.message}`);
  }
}

/**
 * The open project as the worker now holds it, or null when it is gone
 * (deleted in another panel or by a sync). Null too while no project is open.
 */
async function reloadOpenProject() {
  if (!activeProject) return null;
  const response = await send({ type: 'PROJECT_GET', project_id: activeProject.project_id });
  return response?.ok ? response.project : null;
}

/**
 * Re-render whichever list view is appropriate after a resolution so the
 * attention indicators reflect the current SyncState. Returns to the project
 * detail when a project is open, otherwise the projects list.
 */
async function refreshSyncViews() {
  activeProject = await reloadOpenProject();
  activeRecording = null;
  if (activeProject) {
    renderProjectDetail();
    showView('project');
    return;
  }
  await loadProjectsList();
}

/**
 * What a sync that ends does to the view (the desktop panel follows the same
 * rule). The panel looks up again, in the worker's projects, the project it
 * shows. Where it is still there, the view stays: the list in view is
 * re-rendered, a recording the view shows has its steps shown as the worker
 * now holds them, and the badge reads the worker's capture flag. Where the
 * project is gone, the panel shows the projects list and tells the person. An
 * open resolution item is redrawn from the new sync state, or closed with a
 * notice where the sync left nothing to resolve for it.
 *
 * A recording a panel shows is never gone here: the cycle's reconcile step
 * locks it, and halts while capture runs (sync protocol SP-7).
 */
async function refreshViewAfterSync(tell = dialogs.alert) {
  const project = await reloadOpenProject();
  if (activeProject && !project) {
    const gone = syncRemovedNotice('project', activeProject.name);
    workflowUnitRef = null;
    activeRecording = null;
    activeProject = null;
    await loadProjectsList(tell);
    tell(gone);
    return;
  }
  const recording =
    project && activeRecording
      ? ((project.recordings ?? []).find((r) => r.recording_id === activeRecording.recording_id) ??
        null)
      : null;

  activeProject = project;
  if (recording) {
    activeRecording = recording;
    // The badge says Recording only while capture goes to this recording.
    isRecording = await isCapturing(recording.recording_id);
    updateRecordingUI();
    // Redrawn even while another view covers it, so going back shows it.
    activeSteps = resolveActiveSteps(recording);
    recordingTitle.textContent = recording.name;
    renderStepList();
  }
  if (!views.projects.classList.contains('hidden')) {
    await loadProjectsList(tell);
  } else if (activeProject && !views.project.classList.contains('hidden')) {
    renderProjectDetail();
  } else if (workflowUnitRef && !views.syncWorkflow.classList.contains('hidden')) {
    await redrawOpenWorkflow(tell);
  }
}

/**
 * Redraw the open resolution item from the current sync state, or, where the
 * state holds nothing to resolve for it any more, close it and say so.
 */
async function redrawOpenWorkflow(tell) {
  const unitRef = workflowUnitRef;
  if (renderWorkflow(syncState, unitRef).kind === null) {
    const held = await heldProjects();
    workflowUnitRef = null;
    await refreshSyncViews();
    tell(syncSettledNotice(unitRef, held?.projects));
  } else {
    await openWorkflow(unitRef, undefined, tell);
  }
}

btnSyncWorkflowBack.addEventListener('click', () => {
  workflowOpenings++;
  workflowUnitRef = null;
  refreshSyncViews();
});

btnSettings.addEventListener('click', () => {
  // If already in settings, treat as Back
  if (!views.settings.classList.contains('hidden')) {
    returnFromSettings();
    return;
  }
  // Find the currently visible non-settings view to return to
  const current = Object.entries(views).find(
    ([key, el]) => key !== 'settings' && el && !el.classList.contains('hidden'),
  );
  settingsReturnView = current ? current[0] : 'projects';
  loadAndPopulateDispatchSettings();
  loadAndPopulateSyncSettings();
  showView('settings');
});

/**
 * Show the view Settings was opened from again. A resolution item is redrawn
 * from the current sync state, since a sync may have ended while Settings
 * covered it (returnToOpenWorkflow).
 */
function returnFromSettings() {
  if (settingsReturnView === 'syncWorkflow') {
    returnToOpenWorkflow().catch(() => refreshSyncViews());
    return;
  }
  showView(settingsReturnView);
  if (settingsReturnView === 'project') updateDispatchButton();
}

/**
 * Back from Settings to the resolution item it covered: the item is drawn
 * from the current sync state before it is shown, so its old content is never
 * shown or acted on; where nothing is left to resolve, the view it was opened
 * from is shown with the settled notice. The item is let go while this runs,
 * so a sync that ends meanwhile does not draw it or say so a second time.
 */
async function returnToOpenWorkflow() {
  const unitRef = workflowUnitRef;
  workflowUnitRef = null;
  if (!unitRef) {
    await refreshSyncViews();
    return;
  }
  if (renderWorkflow(syncState, unitRef).kind === null) {
    const held = await heldProjects();
    await refreshSyncViews();
    dialogs.alert(syncSettledNotice(unitRef, held?.projects));
    return;
  }
  // Settings still shows after a failed load, so the next Back tries again.
  if ((await openWorkflow(unitRef)) === false) workflowUnitRef = unitRef;
}

btnSettingsBack.addEventListener('click', returnFromSettings);

// ─── Metadata editor ──────────────────────────────────────────────────────────

/**
 * Save the metadata the list now shows through its message, which names the
 * project or recording; the panel's copy takes the metadata once the worker
 * accepts it.
 */
async function saveMetadata(holder, { metadata, taken }, sendMetadata) {
  const response = await sendMetadata(metadata ?? null);
  if (!response?.ok) {
    alertFailed('Saving metadata', response);
    return;
  }
  // A sync that ended meanwhile has the panel hold a newer copy of the same one.
  const shown = holder.recording_id ? activeRecording : activeProject;
  const same =
    shown?.project_id === holder.project_id && shown?.recording_id === holder.recording_id;
  for (const copy of same ? [holder, shown] : [holder]) {
    if (metadata) copy.metadata = metadata;
    else delete copy.metadata;
  }
  taken();
}

// Project metadata
btnAddProjectMetadata.addEventListener('click', () => {
  addMetadataRow(projectMetadataList);
});

projectMetadataList.addEventListener('click', async (e) => {
  if (e.target.classList.contains('metadata-remove')) {
    e.target.closest('.metadata-row').remove();
    await saveMetadata(
      activeProject,
      readMetadataList(projectMetadataList, activeProject.metadata),
      (metadata) =>
        send({ type: 'PROJECT_SET_METADATA', project_id: activeProject.project_id, metadata }),
    );
  }
});

projectMetadataList.addEventListener('change', async () => {
  await saveMetadata(
    activeProject,
    readMetadataList(projectMetadataList, activeProject.metadata),
    (metadata) =>
      send({ type: 'PROJECT_SET_METADATA', project_id: activeProject.project_id, metadata }),
  );
});

// Recording metadata
btnAddRecordingMetadata.addEventListener('click', () => {
  addMetadataRow(recordingMetadataList);
});

recordingMetadataList.addEventListener('click', async (e) => {
  if (e.target.classList.contains('metadata-remove')) {
    e.target.closest('.metadata-row').remove();
    await saveMetadata(
      activeRecording,
      readMetadataList(recordingMetadataList, activeRecording.metadata),
      (metadata) => send({ type: 'RECORDING_SET_METADATA', ...shownIds(), metadata }),
    );
  }
});

recordingMetadataList.addEventListener('change', async () => {
  await saveMetadata(
    activeRecording,
    readMetadataList(recordingMetadataList, activeRecording.metadata),
    (metadata) => send({ type: 'RECORDING_SET_METADATA', ...shownIds(), metadata }),
  );
});

// ─── Local control channel ────────────────────────────────────────────────────
// An opt-in channel through which a program on this computer runs a closed set
// of this panel's actions: its structuring actions and, when the person allows
// it at turn-on, the export of the open project. The rules — what may be dialled, the
// pairing, the command set — live in control-channel.js; the on/off switch
// and the socket in control-channel-host.js; the command-to-action mapping in
// control-commands.js. This section binds them to the panel: the actions above
// are the ones a click runs, so the view follows every command, and the channel
// exists only in this page's memory, so it ends when the panel closes.

const btnControlChannel = $('btn-control-channel');
const controlChannelSetup = $('control-channel-setup');
const controlChannelPort = $('control-channel-port');
const controlChannelError = $('control-channel-error');
const controlChannelNotice = $('control-channel-notice');
const btnControlChannelOn = $('btn-control-channel-on');
const controlChannelIndicator = $('control-channel-indicator');
const controlChannelIndicatorText = $('control-channel-indicator-text');
const controlChannelCode = $('control-channel-code');
const controlChannelExport = $('control-channel-export');
const controlChannelAllowExport = $('control-channel-allow-export');
// The grant starts unticked on every load, whatever form state the browser
// restores (control-channel LC-1).
controlChannelAllowExport.checked = false;
const btnControlChannelOff = $('btn-control-channel-off');

const controlExecutor = createControlExecutor({
  getState: () => ({
    project: activeProject,
    recording: activeRecording,
    capturing: isRecording && activeRecording !== null,
    pendingCount,
    stepCount: activeRecording ? activeSteps.length : 0,
    rerecording: rerecordLogicalId !== null,
    busy: commitInProgress || rerecordOpening,
    // A message left up blocks nothing; a question awaits the person's answer.
    asking: dialogs.isAsking(),
    storageQuota,
  }),
  createProject: holdingCommit(async (name) => {
    // Leave an open recording the way the Projects breadcrumb does.
    if (isRecording) await stopCapture();
    const response = await createProjectNamed(name);
    updateRecordingUI();
    return response;
  }),
  createRecording: holdingCommit(createRecordingNamed),
  setCapture: holdingCommit(setCapturing),
  commitStep: holdingCommit(submitStepCommit),
  exportProject: buildExportOfOpenProject,
});

/**
 * Run a channel action holding the flag a person's commit holds, so the two
 * never interleave: the executor refuses a command while the flag is up, and a
 * click on a commit or re-record control is ignored while a command holds it.
 */
function holdingCommit(action) {
  return async (...args) => {
    commitInProgress = true;
    try {
      return await action(...args);
    } finally {
      commitInProgress = false;
    }
  };
}

/** Show the channel's state: the indicator while it is on, the setup group's notice when it turned itself off. */
function renderControlChannel(status) {
  const on = status.state !== 'off';
  controlChannelIndicator.classList.toggle('hidden', !on);
  btnControlChannelOn.disabled = on;
  controlChannelPort.disabled = on;
  // The grant is fixed at turn-on and gone at turn-off (control-channel LC-1).
  controlChannelAllowExport.disabled = on;
  if (!on) controlChannelAllowExport.checked = false;
  controlChannelExport.textContent = describeExportGrant(status);
  controlChannelExport.classList.toggle('hidden', !(on && status.exportAllowed));
  if (status.state === 'connecting') {
    controlChannelIndicatorText.textContent = `Local control is on, waiting for a program on port ${status.port}. Pairing code: `;
  } else if (status.state === 'awaiting-pair') {
    controlChannelIndicatorText.textContent = 'Local control is on, pairing. Pairing code: ';
  } else if (status.state === 'paired') {
    controlChannelIndicatorText.textContent = 'Local control is on. A local program is connected.';
  }
  controlChannelCode.textContent = status.code ?? '';
  controlChannelCode.classList.toggle('hidden', status.code === null);
  controlChannelNotice.textContent = status.notice ?? '';
  controlChannelNotice.classList.toggle('hidden', status.notice === null);
  // A channel that turned itself off says why where the person turns it on again.
  if (status.notice !== null) showControlChannelSetup(true);
}

function showControlChannelSetup(show) {
  controlChannelSetup.classList.toggle('hidden', !show);
  btnControlChannel.setAttribute('aria-expanded', String(show));
}

const controlChannel = createControlChannelHost({
  createSocket: (url) => new WebSocket(url),
  fillRandom: (bytes) => crypto.getRandomValues(bytes),
  execute: controlExecutor,
  onChange: renderControlChannel,
});

btnControlChannel.addEventListener('click', () =>
  showControlChannelSetup(controlChannelSetup.classList.contains('hidden')),
);

function turnControlChannelOn() {
  const result = controlChannel.enable(controlChannelPort.value.trim(), {
    allowExport: controlChannelAllowExport.checked,
  });
  controlChannelError.textContent = result.ok ? '' : result.error;
  controlChannelError.classList.toggle('hidden', result.ok);
  if (result.ok) showControlChannelSetup(false);
}

btnControlChannelOn.addEventListener('click', turnControlChannelOn);
controlChannelPort.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') turnControlChannelOn();
});

btnControlChannelOff.addEventListener('click', () => controlChannel.disable());

// ─── Init ─────────────────────────────────────────────────────────────────────

await loadTheme();
await loadRecordingMode();
dispatchSettings = await adapter.loadSettings();
syncSettings = await adapter.loadSyncSettings();
// Load the durable conflict-handling state so attention indicators render on the
// first project-list paint. A missing/empty blob normalizes to an empty
// SyncState, so this is safe before any sync has run.
syncState = await loadSyncState(adapterSyncStore);
// Reflect the persisted Auto-Sync setting in the manual Sync button immediately:
// when Auto-Sync is already active (e.g. enabled in a prior session and still
// running in the service worker) the button starts hidden.
updateSyncButton();
loadProjectsList();
