/**
 * sync-client.js — Platform-agnostic remote sync logic
 *
 * Contains push/pull operations, payload construction, and error types
 * for bidirectional HTTP synchronization of Docent projects with a remote server.
 * Uses fetch API only — no DOM, no platform APIs.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): the pull path reconstructs projects through an explicit field allowlist over the format's project/recording/step shapes (the same projection the sync digest stands on), so format field changes and this allowlist move together; the per-platform schemas are authoritative for field semantics.

import { isValidUuidv7 } from './lib/uuid-v7.js';
import { stampFromSchema, checkStampCompatibility } from './lib/format-stamp.js';
import { validatePayload } from './lib/validate-import.js';
import { httpRequest } from './lib/http-transport.js';
import {
  loadSyncState,
  saveSyncState,
  upsertReview,
  upsertConflict,
  clearItem,
  clearPendingItem,
  getItem,
  forgetProject,
  PROJECT_UNIT_KEY,
  unitKeyOf,
  getSettings,
  isDismissedIncoming,
} from './sync-store.js';
import { classifyProject, classifyUnit } from './conflict-detector.js';
import {
  getBaseline,
  advanceBaseline,
  getRecordingBaselineDigests,
  holdsProjectAgreement,
} from './sync-baseline.js';
import {
  isContentFastForward,
  incomingDismissalDigest,
  isDeclinedIncoming,
  projectMetaSkeleton,
} from './conflict-resolution.js';
import { digestProject, digestRecording, digestProjectMetadata } from './sync-digest.js';

/**
 * Error thrown by sync operations for HTTP or network failures.
 */
export class SyncError extends Error {
  /**
   * @param {string} message
   * @param {number|null} status — HTTP status code, or null for network errors
   * @param {string|null} projectName — which project failed, or null for manifest
   */
  constructor(message, status, projectName) {
    super(message);
    this.name = 'SyncError';
    this.status = status;
    this.projectName = projectName;
  }
}

/**
 * An error a host throws with a fixed message of its own code, as its
 * `holdStep` does when the step cannot start: the message holds nothing a
 * person wrote, so a cycle that stops on it writes it to the console.
 */
export class CycleStopError extends Error {
  /** @param {string} message - a fixed text of the code that throws it */
  constructor(message) {
    super(message);
    this.name = 'CycleStopError';
  }
}

/**
 * Why a sync cycle halted, or `null` when it ran to completion. Mirrors the
 * `HaltReason` contract in sync-types.js:
 *   - `'auth'`                        — server returned 401/403
 *   - `'capture-active'`              — capture is running; no cycle starts
 *   - `'pending-actions-unprotected'` — a recording holding Pending Actions was
 *                                       neither locked nor capture-halted
 *   - `'internal-error'`              — detection threw internally, or a version
 *                                       could not be retained while recording a
 *                                       Conflict; the entire sync aborts/blocks
 *                                       with all durable state preserved
 *
 * @typedef {('auth'|'capture-active'|'pending-actions-unprotected'|'internal-error'|null)} HaltReason
 */

/**
 * @typedef {Object} SyncResult
 * @property {string[]} pushed - project_ids successfully pushed
 * @property {string[]} pulled - project_ids successfully pulled
 * @property {SyncError[]} errors - errors encountered (non-fatal per-project)
 * @property {SyncError[]} mismatched - projects skipped on pull due to a
 *   docent_format platform/version mismatch (distinct from `errors` so the UI
 *   can present them as a compatibility issue, not a failure)
 * @property {import('./sync-types.js').UnitRef[]} review - unitRefs newly in, or
 *   kept in, Review-and-Accept (empty until the deferral phase is wired in)
 * @property {import('./sync-types.js').UnitRef[]} conflicts - unitRefs newly in,
 *   or kept in, Conflict (empty until the deferral phase is wired in)
 * @property {import('./sync-types.js').UnitRef[]} autoAppliedUpdates - unitRefs
 *   auto-applied as fast-forward updates because Auto-Accept-Updates is ON and the
 *   incoming version is an append-only superset of the baseline
 * @property {import('./sync-types.js').UnitRef[]} autoAppliedDeletions - unitRefs
 *   auto-applied as server-side deletions because Auto-Accept-Deletions is ON
 * @property {import('./sync-types.js').LeftOutRecording[]} leftOut - the locked
 *   recordings a change waits for, here or on the server, which the cycle left
 *   out (sync-protocol SP-7)
 * @property {boolean} halted - true on auth failure, capture-active, a
 *   pending-actions safety halt, or an internal detection/abort failure
 * @property {HaltReason} haltReason - why the cycle halted, or null when it completed
 */

/**
 * Builds request headers for sync operations.
 * Includes Bearer token when apiKey is non-null.
 * @param {string|null} apiKey
 * @returns {object}
 */
export function buildHeaders(apiKey) {
  const headers = {};
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

/**
 * Constructs the Full_Project_Payload shape for a project.
 * Sends full step history without filtering.
 *
 * The payload carries the self-describing `docent_format` stamp (read off the
 * composed schema, the single source of truth). Sync used to omit the stamp,
 * but with client auto-update two clients on one server can be on different
 * schema versions/platforms; the stamp lets the puller detect that. See
 * docs/api/sync-protocol.md.
 *
 * ── Per-unit assembly mode ─────────────────────────────────────
 * The push is a whole-project write that REPLACES the stored copy (sync-protocol
 * SP-4), so two rules govern what the payload may contain:
 *   - it never drops a recording the server holds unless this client deleted
 *     it outside a conflict (sync-protocol SP-13), because the replacing write
 *     would read an omission as a deliberate deletion; and
 *   - it must not OVERWRITE the server's copy of a recording that this client has
 *     not adopted: a deferred (Review, Conflict or declined) or Locked recording
 *     is sent at its version in this cycle's pull, not at the un-reconciled
 *     local edits.
 * When an `assembly` is supplied (the conflict-aware push path), it carries the
 * already-resolved per-unit project metadata and recordings, so this function
 * just stamps and wraps them. When `assembly` is omitted (the legacy
 * whole-project push, and direct callers), the project's own metadata and every
 * one of its recordings are sent at their committed local state — `steps` is the
 * full committed history; Pending Actions live elsewhere and are never part of
 * the payload.
 *
 * @param {object} project - the project whose identity (and, without an
 *   `assembly`, whose recordings) are pushed
 * @param {object} schema - the composed platform schema (source of the stamp)
 * @param {{projectMeta: object, recordings: import('./sync-types.js').RecordingCopy[]}} [assembly]
 *   pre-resolved per-unit payload parts from {@link buildProjectPushAssembly};
 *   when present, `projectMeta` and `recordings` are used verbatim (already
 *   allowlisted projections) instead of the project's own local versions
 * @returns {object} { docent_format, project: {...}, recordings: [...] }
 */
export function buildPayloadForProject(project, schema, assembly = null) {
  return {
    docent_format: stampFromSchema(schema),
    project: assembly ? assembly.projectMeta : projectMetaSkeleton(project),
    recordings: assembly
      ? assembly.recordings
      : (project.recordings ?? []).map(recordingProjection),
  };
}

/**
 * Assemble the per-unit push parts for ONE project, the conflict-aware push
 * body, by sync-protocol SP-13's table. The server's version of the project is
 * this cycle's pull (`pulled`) and nothing else: a project this cycle did not
 * pull has no server version, and no older retained copy stands in for one.
 *
 * For each recording present in the reconciled (merged) project:
 *   - a DEFERRED recording (an active Review or Conflict for its `unitRef`, or
 *     a pulled version the person declined) or a LOCKED one (open in the
 *     Recording_View) carries its pulled version, NOT its un-reconciled local
 *     edits, so the whole-project write cannot overwrite a server change this
 *     client has not adopted;
 *   - a deferred or locked recording the pull does not hold is left out when
 *     it is deferred (a stored review or conflict means the server has held
 *     it) or held in the baseline: the server has deleted it and this client
 *     keeps it. Only a locked recording with neither falls back
 *     to its local version;
 *   - every other recording (clean-local-new, `changed-local-outgoing`,
 *     `already-converged`, or an auto-applied incoming version) carries its
 *     local version.
 * For each recording in the pull and absent here: one this client deleted
 * outside a conflict (`deletedHere`) is left out; every other one (a deletion
 * here in a delete-vs-change conflict, or a server addition whose adoption
 * failed) carries its pulled version.
 *
 * The project metadata follows the same rule: a project-level deferral sends
 * the pulled metadata, otherwise the local metadata is sent.
 *
 * ── `writeNeeded` (the "nothing to write" signal) ─────────────────────
 *
 * A project has nothing to write when its payload holds exactly the pulled
 * version's recordings, each content-identical (by canonical digest) to its
 * pulled version, with the same project metadata: the PUT would only re-send
 * the server's own bytes. The code reaches that by marking a write whenever
 * the metadata differs, an emitted recording has no equal pulled counterpart,
 * or a pulled recording is left out because it was deleted here. Every other
 * pulled recording is emitted, so those three checks decide the comparison.
 * With no pulled version every project has something to write.
 *
 * @param {import('./sync-types.js').SyncState} state - the reconciled
 *   SyncState (read-only): baselines, reviews, and conflicts
 * @param {object} project - the reconciled (merged) project to assemble for
 * @param {Set<string>} lockedRecordingIds - the Locked_Recording set
 * @param {object} [cycle] - what this cycle's pull and reconcile phases found
 * @param {object | null} [cycle.pulled] - this project as this cycle's pull
 *   returned it, or null when the pull did not return it. Only this version is
 *   the server's: an older retained copy is never a source for the payload.
 * @param {Set<string>} [cycle.declined] - unitRefs whose pulled version this
 *   cycle is one the person declined (sync-protocol SP-18): treated as deferred
 * @param {Set<string>} [cycle.deletedHere] - unitRefs of recordings this client
 *   deleted outside a conflict this cycle: left out, and a reason to write
 *
 * `toKeep` names every unit the payload carries at its version here, open or
 * not, where that version differs from the unit's baseline entry: the versions
 * SP-10 keeps. Each is a unit key ({@link unitKeyOf}) with the digest of the
 * version sent.
 *
 * @returns {{ projectMeta: object, recordings: import('./sync-types.js').RecordingCopy[], writeNeeded: boolean, toKeep: {unitKey: string, digest: string}[] }}
 */
function buildProjectPushAssembly(
  state,
  project,
  lockedRecordingIds,
  { pulled = null, declined = new Set(), deletedHere = new Set() } = {},
) {
  const project_id = project.project_id;
  const locked = lockedRecordingIds instanceof Set ? lockedRecordingIds : new Set();
  const baselineDigests = baselineDigestsOf(getBaseline(state, project_id));
  const toKeep = [];
  // Name a unit sent at its version here for SP-10 to keep, unless that version
  // is its baseline entry.
  const keepIfNotBaseline = (unitKey, digest) => {
    if (digest !== baselineDigests.get(unitKey)) toKeep.push({ unitKey, digest });
  };

  const isDeferred = (unitRef) =>
    Boolean(state?.reviews?.[unitRef]) ||
    Boolean(state?.conflicts?.[unitRef]) ||
    declined.has(unitRef);

  // True once the payload differs from the pulled version (see the JSDoc).
  let writeNeeded = false;

  // A project-level deferral sends the pulled metadata, so a project-metadata
  // change under review or conflict is not clobbered.
  let projectMeta;
  if (isDeferred(project_id) && pulled) {
    projectMeta = projectMetaSkeleton(pulled);
  } else {
    projectMeta = projectMetaSkeleton(project);
    keepIfNotBaseline(PROJECT_UNIT_KEY, digestProjectMetadata(projectMeta));
  }
  if (digestProjectMetadata(projectMeta) !== digestProjectMetadata(pulled)) {
    writeNeeded = true;
  }

  const recordings = [];
  for (const rec of project.recordings ?? []) {
    const unitRef = `${project_id}:${rec.recording_id}`;
    const agreed = pulled ? findRecordingById(pulled, rec.recording_id) : null;
    const held = locked.has(rec.recording_id) || isDeferred(unitRef);

    // Left out (SP-13): a recording the server has deleted (absent from the
    // pull) that this client keeps as a deferred unit, or as a locked one held
    // in the baseline. A stored review or conflict means the server has held
    // it, so a deferred recording is kept, not new.
    if (held && !agreed && (isDeferred(unitRef) || baselineDigests.has(rec.recording_id))) {
      continue;
    }

    // Deferred or locked: its pulled version, so the write cannot clobber a
    // server change this client has not adopted. A locked recording with no
    // pulled version, no baseline entry and no deferral falls back to its
    // local version. Every other one (clean, changed-local-outgoing,
    // already-converged, auto-applied) goes at its local version.
    const sentHere = !held || !agreed;
    const wire = recordingProjection(sentHere ? rec : agreed);
    const wireDigest = digestRecording(wire);
    if (sentHere) keepIfNotBaseline(rec.recording_id, wireDigest);

    // A write when it has no equal pulled counterpart.
    if (!agreed || wireDigest !== digestRecording(agreed)) {
      writeNeeded = true;
    }
    recordings.push(wire);
  }

  // A recording in the pull and absent here (SP-13): one this client deleted
  // outside a conflict is left out, which makes the payload differ from the
  // pull; every other one is sent at its pulled version.
  const localIds = new Set((project.recordings ?? []).map((rec) => rec.recording_id));
  for (const pulledRecording of pulled?.recordings ?? []) {
    if (localIds.has(pulledRecording.recording_id)) continue;
    if (deletedHere.has(`${project_id}:${pulledRecording.recording_id}`)) {
      writeNeeded = true;
      continue;
    }
    recordings.push(recordingProjection(pulledRecording));
  }

  return { projectMeta, recordings, writeNeeded, toKeep };
}

/**
 * The projects of a host's list, in order. A list written by an earlier
 * version can hold null where a decision removed a project, or among a
 * project's recordings; neither is a project or a recording, and each is left
 * out, so no stored list keeps a cycle from running. A list that holds
 * projects and recordings only, and a value that is no list, are handed back
 * as they are, so a cycle that halts hands back what it was given.
 *
 * @param {unknown} list
 * @returns {unknown}
 */
function projectsOf(list) {
  if (!Array.isArray(list)) return list;
  const isEntry = (value) => value !== null && typeof value === 'object';
  const clean = (project) =>
    Array.isArray(project.recordings) && !project.recordings.every(isEntry)
      ? { ...project, recordings: project.recordings.filter(isEntry) }
      : project;
  const projects = list.filter(isEntry);
  const cleaned = projects.map(clean);
  const unchanged =
    projects.length === list.length && cleaned.every((project, i) => project === projects[i]);
  return unchanged ? list : cleaned;
}

/**
 * The messages a stopped cycle's console line shows, each by the fixed text it
 * shows: the browser's storage quota error as the browser words it, and a
 * read of a missing value or a value that is not a function or not iterable
 * by their fixed part alone, without the key or the name they quote. Any other
 * message is withheld.
 *
 * @type {Array<[RegExp, (message: string) => string]>}
 */
const SHOWN_MESSAGES = [
  [/^(Resource::kQuotaBytes|QUOTA_BYTES(_PER_ITEM)?) quota exceeded$/, (message) => message],
  [
    /^Cannot read properties of (null|undefined) \(reading '[^']*'\)$/,
    (message) => message.replace(/ \(reading .*$/, ''),
  ],
  [/^.+ is not a function$/, () => 'a value is not a function'],
  [/^.+ is not iterable$/, () => 'a value is not iterable'],
];

/**
 * Write to the console why a cycle stopped in its reconcile step, which
 * changed nothing (SP-19): the error's kind; its message where it is a
 * {@link CycleStopError}, or the text {@link SHOWN_MESSAGES} gives for it; and
 * the code locations of its stack, read after the lines of its message.
 *
 * @param {unknown} err
 * @returns {void}
 */
function logStoppedCycle(err) {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? String(err.message) : '';
  const known = SHOWN_MESSAGES.find(([shape]) => shape.test(message));
  let shown = `${name} (message withheld)`;
  if (err instanceof CycleStopError) shown = `${name}: ${message}`;
  else if (known) shown = `${name}: ${known[1](message)}`;
  const header = message ? `${name}: ${message}` : name;
  const stack = err instanceof Error && typeof err.stack === 'string' ? err.stack : '';
  const frames = stack.startsWith(header)
    ? stack
        .slice(header.length)
        .split('\n')
        .filter((line) => /^\s+at /.test(line))
        .slice(0, 8)
    : [];
  console.error(['[Docent] The sync stopped and changed nothing:', shown, ...frames].join('\n'));
}

/**
 * Returns true if the status code indicates an auth failure (401 or 403).
 * @param {number|null} status
 * @returns {boolean}
 */
function isAuthError(status) {
  return status === 401 || status === 403;
}

/**
 * Normalize a value that should be a `Set<string>` of `recording_id`s into a
 * real Set. `LiveState` is platform-provided, so it is treated defensively: a
 * Set is taken as-is, an array is wrapped, and anything else (null/undefined,
 * or a malformed adapter) yields an empty set so a missing signal never
 * accidentally protects or exposes a recording.
 *
 * @param {unknown} value - the raw return of a LiveState id-set accessor
 * @returns {Set<string>}
 */
function toIdSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  return new Set();
}

/**
 * What a halted cycle hands back: nothing pushed, pulled or classified, the
 * errors and mismatches met so far, and the local projects as they were.
 *
 * @param {HaltReason} haltReason
 * @param {Array<object>} errors
 * @param {Array<object>} mismatched
 * @param {Array<object>} projects
 * @returns {{ result: SyncResult, projects: Array<object> }}
 */
function haltedCycle(haltReason, errors, mismatched, projects) {
  return {
    result: {
      pushed: [],
      pulled: [],
      errors,
      mismatched,
      review: [],
      conflicts: [],
      autoAppliedUpdates: [],
      autoAppliedDeletions: [],
      leftOut: [],
      halted: true,
      haltReason,
    },
    projects,
  };
}

/**
 * Pre-flight live-work gate — evaluated before any push/pull/merge so a
 * gate is a hard block, not an advisory check.
 *
 * Two-tier live-work protection, in order:
 *   1. **Capture-Active halt.** While capture is running, no sync
 *      cycle starts: no push, no pull, no merge. Because capture always occurs
 *      inside an Open_Recording, the capture halt protects every recording that
 *      holds Pending Actions, so the pending-actions assertion below is moot and
 *      is intentionally skipped.
 *   2. **Pending-Actions safety assertion.** When capture is not
 *      active, every recording that holds uncommitted Pending Actions must be
 *      protected by the Locked_Recording exclusion (the only protection left
 *      once the capture halt is off). If any such recording is unprotected, all
 *      sync halts immediately — without trying to re-engage either protection
 *      mechanism or otherwise recover.
 *
 * The gate operates purely on the synchronous `LiveState` signals; it never
 * inspects Pending Actions content. Sync reads only committed `recording.steps`,
 * and this gate is what guarantees an unprotected pending recording is
 * never reached by the later phases.
 *
 * @param {import('./sync-types.js').LiveState} liveState - platform live-work signals
 * @returns {{ halted: boolean, haltReason: HaltReason, lockedRecordingIds: Set<string>, pendingRecordingIds: Set<string> }}
 *   `halted`/`haltReason` describe a blocking gate (or `{ halted: false }` to
 *   proceed); `lockedRecordingIds` is the computed Locked_Recording set for the
 *   phases that follow, and `pendingRecordingIds` the recordings that hold
 *   Pending Actions, each of them locked where the gate does not halt.
 */
function evaluatePreflightGate(liveState) {
  // Tier 1 — Capture-Active halt. No cycle starts at all.
  if (liveState.isCaptureActive()) {
    return {
      halted: true,
      haltReason: 'capture-active',
      lockedRecordingIds: new Set(),
      pendingRecordingIds: new Set(),
    };
  }

  // Compute the Locked_Recording set once for the assertion and the later phases.
  const lockedRecordingIds = toIdSet(liveState.getLockedRecordingIds());

  // Tier 2 — Pending-Actions safety assertion. With the capture
  // halt off, a recording holding Pending Actions is safe only if it is locked.
  const pendingRecordingIds = toIdSet(liveState.recordingsWithPendingActions());
  for (const recordingId of pendingRecordingIds) {
    if (!lockedRecordingIds.has(recordingId)) {
      return {
        halted: true,
        haltReason: 'pending-actions-unprotected',
        lockedRecordingIds,
        pendingRecordingIds,
      };
    }
  }

  return { halted: false, haltReason: null, lockedRecordingIds, pendingRecordingIds };
}

/**
 * Deep, independent copy of an allowlisted, JSON-serializable projection. A JSON
 * round-trip is sufficient and deterministic here because every value retained
 * as a snapshot is an allowlisted {@link import('./sync-types.js').ProjectCopy}
 * reconstruction (built by {@link pullProjects}), never raw server JSON and never
 * a value with functions/cycles. The copy guarantees the retained snapshot can
 * never be mutated through a reference shared with the merged-projects list.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Land each accepted pulled payload into a retained Sync_Snapshot in the
 * {@link import('./sync-types.js').SyncState}, keyed by `project_id`.
 *
 * Pull never overwrites local data directly: instead, every payload that passed
 * the stamp-compatibility and schema-validation safeguards (i.e. every project in
 * `pullResult.projects`) is retained here as a recoverable copy. Retaining the
 * incoming version is the precursor to detection/classification (wired in a later
 * task); for now the snapshot simply guarantees the incoming version stays
 * recoverable rather than being silently dropped or applied.
 *
 * Stamp-incompatible (`mismatched`) and schema-invalid (`errors`) projects are
 * NOT present in `pulledProjects`, so they are never retained as snapshots — they
 * remain compatibility skips / errors and never become snapshots or conflicts.
 *
 * The snapshot map is keyed by `project_id`, so re-pulling the same project on a
 * later cycle refreshes its snapshot rather than accumulating duplicates.
 *
 * @param {import('./sync-types.js').SyncState} state - the loaded SyncState; its
 *   `snapshots` map is mutated in place
 * @param {object[]} pulledProjects - accepted pulled projects (allowlisted copies)
 * @param {() => number} [now=Date.now] - clock source (injectable for tests);
 *   used only to stamp the informational `pulledAt`
 * @returns {void}
 */
function retainSnapshots(state, pulledProjects, now = Date.now) {
  if (!state.snapshots) state.snapshots = {};
  const pulledAt = new Date(now()).toISOString();
  for (const project of pulledProjects) {
    state.snapshots[project.project_id] = {
      payload: deepCopy(project),
      pulledAt,
    };
  }
}

/**
 * The known-field projection of a pulled payload's top-level envelope: the
 * `docent_format`, `project`, and `recordings` fields of Full_Project_Payload.
 *
 * This is where the pull path delivers the sync protocol's forward-compatibility
 * rule (sync-protocol SP-5) while the `.docent.json` envelope stays closed
 * (session-format SF-14): {@link pullProjects} validates and reconstructs from
 * the projection, so a top-level field a later protocol version adds is dropped
 * here rather than failing the project.
 *
 * Each key is read literally, never by iterating the payload's own keys, so the
 * projection carries the allowlist posture of the reconstruction it feeds. A key
 * the payload carries is carried over and a key it omits stays omitted, so the
 * schema sees each known field exactly as sent.
 *
 * A payload that is not a Full_Project_Payload at all leaves here in one of two
 * shapes: `null` and the primitives are handed back unchanged, while an array —
 * an object to `typeof` — carries none of the three keys and so projects to
 * `{}`. Both shapes reach {@link pullProjects}'s stamp stage first, which reads
 * no usable `docent_format` off either and reports the project as a missing or
 * malformed stamp (`mismatched`); the validation stage is not where that
 * diagnosis lands on the normal path.
 *
 * Exported so a test can hold the names this function copies against the ones
 * {@link buildPayloadForProject} emits — the weld sync-protocol SP-5 asserts
 * between the pull and push halves, which nothing else holds.
 *
 * @param {unknown} payload - the parsed pulled payload (untrusted)
 * @returns {unknown} the envelope projection, or the payload itself when it is
 *   `null` or a primitive
 */
export function envelopeProjection(payload) {
  if (payload === null || typeof payload !== 'object') return payload;
  const projection = {};
  if (Object.hasOwn(payload, 'docent_format')) projection.docent_format = payload.docent_format;
  if (Object.hasOwn(payload, 'project')) projection.project = payload.project;
  if (Object.hasOwn(payload, 'recordings')) projection.recordings = payload.recordings;
  return projection;
}

/**
 * Push projects to the server.
 * Sends PUT /projects/:id for each project with a Full_Project_Payload body.
 * Non-auth errors on one project do not prevent other projects from being processed.
 *
 * Per-unit conflict-aware push: when `assemblyByProjectId` is
 * supplied (the orchestrator's store path), each project's payload is built from
 * its pre-resolved per-unit assembly (local versions for pushable recordings,
 * pulled versions for deferred/locked recordings, as SP-13 states) instead of
 * its raw local versions. When it is omitted (the legacy whole-project push and direct
 * callers), every project is pushed at its committed local state, unchanged.
 *
 * The caller decides WHICH projects to push: a project with nothing to write is
 * simply not present in `projects`. This function never advances the
 * Sync_Baseline.
 *
 * @param {string} serverUrl - base URL of the sync server
 * @param {string|null} apiKey - Bearer token, or null for unauthenticated
 * @param {object[]} projects - array of (reconciled) project objects to push
 * @param {object} schema - composed platform schema (for the docent_format stamp)
 * @param {Map<string, {projectMeta: object, recordings: import('./sync-types.js').RecordingCopy[]}>} [assemblyByProjectId]
 *   per-project pre-resolved push assemblies; when present, the assembly for a
 *   project_id is used to build its payload
 * @returns {Promise<{pushed: string[], errors: SyncError[], halted: boolean}>}
 */
export async function pushProjects(
  serverUrl,
  apiKey,
  projects,
  schema,
  assemblyByProjectId = null,
) {
  const pushed = [];
  const errors = [];

  for (const project of projects) {
    const assembly = assemblyByProjectId
      ? (assemblyByProjectId.get(project.project_id) ?? null)
      : null;
    const payload = buildPayloadForProject(project, schema, assembly);
    const url = `${serverUrl}/projects/${encodeURIComponent(project.project_id)}`;
    const headers = {
      ...buildHeaders(apiKey),
      'Content-Type': 'application/json',
    };

    let response;
    try {
      response = await httpRequest(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const syncErr = new SyncError(
        `Network error pushing "${project.name}": ${err.message}`,
        null,
        project.name,
      );
      errors.push(syncErr);
      continue;
    }

    if (isAuthError(response.status)) {
      const syncErr = new SyncError(
        `Authentication failed (${response.status}) pushing "${project.name}"`,
        response.status,
        project.name,
      );
      errors.push(syncErr);
      return { pushed, errors, halted: true };
    }

    if (response.ok) {
      pushed.push(project.project_id);
    } else {
      const syncErr = new SyncError(
        `Push failed for "${project.name}" with status ${response.status}`,
        response.status,
        project.name,
      );
      errors.push(syncErr);
    }
  }

  return { pushed, errors, halted: false };
}

/**
 * Pull all projects from the server.
 * Fetches GET /projects for the manifest, then GET /projects/:id for each entry.
 * Non-auth errors on one project do not prevent other projects from being fetched.
 *
 * Each pulled payload is projected onto its known top-level envelope fields
 * ({@link envelopeProjection}) and then checked in two stages before being
 * accepted:
 *   1. **Stamp compatibility** — its `docent_format` must pass the stamp rule
 *      (session-format SF-13, {@link checkStampCompatibility}); a refusal carries
 *      the rule's reason.
 *   2. **Schema validation** — the projection must validate against the
 *      generated platform validator, which sees this client's own version in
 *      the stamp's place.
 *
 * Both are reject-but-log and per-project: a rejected project is skipped and
 * reported (mismatches in `mismatched`, other failures in `errors`); the rest
 * of the pull continues.
 *
 * `unread` names every project whose manifest entry the pull reads but whose
 * payload it did not accept, and `manifestComplete` is true only when the manifest was read as a
 * list whose every entry the pull reads, so that it names every project the
 * server holds. Neither an unread project nor one absent from an incomplete
 * manifest is one the server deleted (sync-protocol SP-8), so reconcile leaves
 * those projects unclassified.
 *
 * @param {string} serverUrl - base URL of the sync server
 * @param {string|null} apiKey - Bearer token, or null for unauthenticated
 * @param {(data: unknown) => boolean & { errors?: object[] }} validator -
 *   generated platform validator, applied to the pulled payload's known-field
 *   projection (see {@link envelopeProjection}; sync-protocol SP-5)
 * @param {{ platform: string, schema_version: string }} localStamp -
 *   this client's expected stamp (from stampFromSchema of its own schema)
 * @returns {Promise<{projects: object[], errors: SyncError[], mismatched: SyncError[], halted: boolean, unread: string[], manifestComplete: boolean}>}
 */
export async function pullProjects(serverUrl, apiKey, validator, localStamp) {
  const projects = [];
  const errors = [];
  const mismatched = [];
  // Every id the pull reads from the manifest, and whether the manifest names
  // every project the server holds: reconcile must not read a project as deleted when the manifest
  // listed it but the pull did not accept it, or when the manifest is not
  // complete enough to say.
  const listed = [];
  let manifestComplete = false;
  const unread = () => {
    const accepted = new Set(projects.map((p) => p.project_id));
    return listed.filter((id) => !accepted.has(id));
  };
  const headers = buildHeaders(apiKey);

  // Fetch manifest
  let manifestResponse;
  try {
    manifestResponse = await httpRequest(`${serverUrl}/projects`, {
      method: 'GET',
      headers,
      // Bypass the HTTP cache. The extension transport is the browser's `fetch`,
      // which otherwise lets the browser serve a STALE manifest/project payload
      // (the reference server, and adopter servers, may send an ETag but no
      // Cache-Control) — making the client miss a concurrent server change and
      // skip the review/conflict it should raise. The desktop's native transport
      // ignores this field (it has no shared browser cache).
      cache: 'no-store',
    });
  } catch (err) {
    const syncErr = new SyncError(
      `Network error fetching project manifest: ${err.message}`,
      null,
      null,
    );
    errors.push(syncErr);
    return { projects, errors, mismatched, halted: false, unread: unread(), manifestComplete };
  }

  if (isAuthError(manifestResponse.status)) {
    const syncErr = new SyncError(
      `Authentication failed (${manifestResponse.status}) fetching project manifest`,
      manifestResponse.status,
      null,
    );
    errors.push(syncErr);
    return { projects, errors, mismatched, halted: true, unread: unread(), manifestComplete };
  }

  if (!manifestResponse.ok) {
    const syncErr = new SyncError(
      `Failed to fetch project manifest with status ${manifestResponse.status}`,
      manifestResponse.status,
      null,
    );
    errors.push(syncErr);
    return { projects, errors, mismatched, halted: false, unread: unread(), manifestComplete };
  }

  // The manifest says which projects exist only when it is a list whose every
  // entry the pull reads. An entry it skips for its id could be any project:
  // the entries it reads are still fetched, but no project's absence from the
  // manifest says the server deleted it. One predicate decides both.
  const readsEntry = (entry) =>
    Boolean(entry) && typeof entry === 'object' && isValidUuidv7(entry.project_id);
  let manifest;
  try {
    manifest = await manifestResponse.json();
  } catch {
    manifest = null;
  }
  if (!Array.isArray(manifest)) {
    errors.push(new SyncError('The project manifest could not be read', null, null));
    return { projects, errors, mismatched, halted: false, unread: unread(), manifestComplete };
  }
  manifestComplete = manifest.every(readsEntry);

  // Fetch each project by id
  for (const entry of manifest) {
    // The manifest comes from the server (untrusted). Validate the id shape
    // before interpolating it into the request path — a malformed or hostile
    // id must not be able to reshape the authenticated request URL (the Bearer
    // token rides along).
    if (!readsEntry(entry)) {
      errors.push(
        new SyncError(`Skipped manifest entry with invalid project_id`, null, entry?.name ?? null),
      );
      continue;
    }
    listed.push(entry.project_id);
    const url = `${serverUrl}/projects/${encodeURIComponent(entry.project_id)}`;

    let response;
    try {
      response = await httpRequest(url, {
        method: 'GET',
        headers,
        // Bypass the HTTP cache so the browser's `fetch` (extension) always reads
        // the server's current bytes — a stale cached project payload here reads
        // as already-converged and silently drops an incoming change. See the
        // manifest fetch above.
        cache: 'no-store',
      });
    } catch (err) {
      const syncErr = new SyncError(
        `Network error fetching project "${entry.name}": ${err.message}`,
        null,
        entry.name,
      );
      errors.push(syncErr);
      continue;
    }

    if (isAuthError(response.status)) {
      const syncErr = new SyncError(
        `Authentication failed (${response.status}) fetching project "${entry.name}"`,
        response.status,
        entry.name,
      );
      errors.push(syncErr);
      return { projects, errors, mismatched, halted: true, unread: unread(), manifestComplete };
    }

    if (!response.ok) {
      const syncErr = new SyncError(
        `Failed to fetch project "${entry.name}" with status ${response.status}`,
        response.status,
        entry.name,
      );
      errors.push(syncErr);
      continue;
    }

    let payload;
    try {
      payload = await response.json();
    } catch (err) {
      errors.push(
        new SyncError(`Could not read project "${entry.name}": ${err.message}`, null, entry.name),
      );
      continue;
    }

    // Project onto the known envelope fields BEFORE the checks below, so an
    // unrecognized top-level field is dropped rather than failing the whole
    // project (SP-5; see {@link envelopeProjection}). Every stage from here on
    // reads the projection.
    const envelope = envelopeProjection(payload);

    // Stage 1 — stamp compatibility. Reject a project whose docent_format the
    // stamp rule refuses (session-format SF-13), with the rule's reason, before
    // the generic schema check (which would only say "invalid").
    // Recorded in `mismatched`, not `errors`, so the UI can phrase it as a
    // compatibility issue rather than a failure. Skipped only when localStamp is
    // unavailable (defensive — callers always provide it). Read off the
    // projection, which carries the payload's own `docent_format` through
    // unchanged.
    if (localStamp) {
      const stampCheck = checkStampCompatibility(envelope, localStamp);
      if (!stampCheck.compatible) {
        mismatched.push(
          new SyncError(`Skipped "${entry.name}": ${stampCheck.message}`, null, entry.name),
        );
        continue;
      }
    }

    // Stage 2 — schema validation of the projection against the platform
    // validator. A malformed payload is skipped and reported (reject-but-log);
    // the rest of the pull continues. The projection preserves every known
    // field exactly as sent, absence included, so a violation inside one — or a
    // required one left out — still fails here.
    // The stamp rule has judged the version, so the validator checks it as this
    // client's own (session-format SF-13); the bounds measure the projection.
    const { valid, errors: validationErrors } = validatePayload(validator, envelope, {
      localStamp,
    });
    if (!valid) {
      errors.push(
        new SyncError(
          `Pulled project "${entry.name}" failed schema validation: ${validationErrors.join('; ')}`,
          null,
          entry.name,
        ),
      );
      continue;
    }

    // Reconstruct project from the validated projection using an explicit
    // field allowlist — never spread untrusted JSON into stored state.
    const project = {
      project_id: envelope.project.project_id,
      name: envelope.project.name,
      created_at: envelope.project.created_at,
      ...(envelope.project.metadata && { metadata: envelope.project.metadata }),
      recordings: (envelope.recordings ?? []).map((r) => ({
        recording_id: r.recording_id,
        name: r.name,
        created_at: r.created_at,
        ...(r.metadata && { metadata: r.metadata }),
        steps: r.steps ?? [],
      })),
    };
    projects.push(project);
  }

  return { projects, errors, mismatched, halted: false, unread: unread(), manifestComplete };
}

// ─── Graded detection — automatic outcomes ───────────

/**
 * Allowlisted projection of a recording, matching the exact field allowlist the
 * pull path uses when it reconstructs a project (see {@link pullProjects}). Used
 * to land an incoming recording into the merged-projects list and the baseline
 * as a clean {@link import('./sync-types.js').RecordingCopy} — never raw server
 * JSON, and unrecognized top-level fields dropped.
 *
 * @param {object} recording
 * @returns {import('./sync-types.js').RecordingCopy}
 */
function recordingProjection(recording) {
  return {
    recording_id: recording.recording_id,
    name: recording.name,
    created_at: recording.created_at,
    ...(recording.metadata && { metadata: recording.metadata }),
    steps: recording.steps ?? [],
  };
}

/**
 * Full allowlisted projection of a project (scalar identity + ordered recording
 * copies), matching the pull reconstruction allowlist. Used when auto-adding a
 * brand-new project to the merged list and recording it as the agreed baseline.
 *
 * @param {object} project
 * @returns {import('./sync-types.js').ProjectCopy}
 */
function projectProjection(project) {
  return {
    ...projectMetaSkeleton(project),
    recordings: (project.recordings ?? []).map(recordingProjection),
  };
}

/**
 * Find a recording by id within a project, or null when absent.
 *
 * @param {object|null} project
 * @param {string} recording_id
 * @returns {object|null}
 */
function findRecordingById(project, recording_id) {
  if (!project) return null;
  const recordings = Array.isArray(project.recordings) ? project.recordings : [];
  return recordings.find((r) => r && r.recording_id === recording_id) ?? null;
}

/**
 * Record agreed units of one project in its Sync_Baseline with one write: the
 * project's own name and metadata when `agreements.meta` is given, otherwise
 * kept as they are, and each agreed recording spliced into the agreed
 * project's recordings in order, replacing its entry or appended, the other
 * agreed recordings preserved. The baseline is per-project and every write
 * re-digests and deep-clones it, so a reconcile step gathers a project's
 * agreements and writes them once. When the project has no baseline yet, the
 * agreed project carries only its `project_id` beside its recordings, so the
 * project's own name and metadata stay without agreement (sync-protocol SP-10).
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {{ meta: object|null, recordings: import('./sync-types.js').RecordingCopy[] }} agreements
 *   - `meta`: a project whose own fields are agreed, or null
 * @returns {void}
 */
function recordAgreements(state, project_id, agreements) {
  const existing = getBaseline(state, project_id);
  const recordings = existing?.agreedState?.recordings ? [...existing.agreedState.recordings] : [];
  for (const recordingCopy of agreements.recordings) {
    const idx = recordings.findIndex((r) => r && r.recording_id === recordingCopy.recording_id);
    if (idx >= 0) recordings[idx] = recordingCopy;
    else recordings.push(recordingCopy);
  }
  let meta = { project_id };
  if (agreements.meta) meta = projectMetaSkeleton(agreements.meta);
  else if (existing) meta = projectMetaSkeleton(existing.agreedState);
  advanceBaseline(state, project_id, { ...meta, recordings });
}

/**
 * Record (or refresh) a single recording in a project's Sync_Baseline as agreed
 * state ({@link recordAgreements} with that recording alone).
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {import('./sync-types.js').RecordingCopy} recordingCopy - the agreed recording
 * @returns {void}
 */
function recordRecordingInBaseline(state, project_id, recordingCopy) {
  recordAgreements(state, project_id, { meta: null, recordings: [recordingCopy] });
}

/**
 * Whether a unit awaits the person's decision: a review or a conflict is
 * stored for it. A dismissal is a decision already made, so it does not count
 * here.
 *
 * @param {import('./sync-types.js').SyncState} state
 * @param {import('./sync-types.js').UnitRef} unitRef
 * @returns {boolean}
 */
function awaitsDecision(state, unitRef) {
  return Boolean(state.reviews?.[unitRef] || state.conflicts?.[unitRef]);
}

/**
 * Settle the stored review or conflict of a unit a pull finds equal on both
 * sides, whose version there digests to `agreedDigest` (null where both sides
 * lack it), keeping any dismissal (sync-protocol SP-10). What decides is the
 * version made on this device that the item holds:
 *   - a review holds only a version the server offered, so it is cleared;
 *   - a conflict is cleared only when its side here equals that version; a
 *     side here retained as deleted is a version too, equal only where both
 *     sides lack the unit. Otherwise the conflict stays.
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {import('./sync-types.js').UnitRef} unitRef
 * @param {string|null} agreedDigest
 * @returns {boolean} true when no review or conflict is left stored for the unit
 */
function settleEqualUnit(state, unitRef, agreedDigest) {
  const conflict = state.conflicts?.[unitRef];
  if (conflict) {
    const digestOf = conflict.recording_id == null ? digestProject : digestRecording;
    const here = conflict.local == null ? null : digestOf(conflict.local);
    if (here !== agreedDigest) return false;
  }
  clearPendingItem(state, unitRef);
  return true;
}

/**
 * Record a project a pull finds equal on both sides as a whole, unit by unit
 * (sync-protocol SP-10). With no review or conflict stored for a unit of it,
 * the whole baseline advances to `incoming`. Otherwise each stored item is
 * settled ({@link settleEqualUnit}), the project's own unit by the whole
 * project; a unit whose item stays, or a locked recording with one, keeps its
 * entry (or its lack of one), and every other unit takes its agreed version.
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {object} incoming - the pulled project, equal to the local one
 * @param {import('./sync-types.js').UnitRef[]} storedRefs - the units of the
 *   project with a review or conflict stored before this cycle
 * @param {Set<string>} locked - the Locked_Recording set
 * @returns {void}
 */
function recordEqualProject(state, project_id, incoming, storedRefs, locked) {
  const agreed = projectProjection(incoming);
  const stays = new Set();
  for (const unitRef of storedRefs) {
    const item = getItem(state, unitRef);
    if (!item) continue;
    const rid = item.recording_id ?? null;
    if (rid != null && locked.has(rid)) {
      stays.add(rid);
      continue;
    }
    const unitCopy = rid == null ? agreed : findRecordingById(agreed, rid);
    const agreedDigest =
      unitCopy == null ? null : rid == null ? digestProject(unitCopy) : digestRecording(unitCopy);
    if (!settleEqualUnit(state, unitRef, agreedDigest)) stays.add(rid);
  }
  if (stays.size === 0) {
    advanceBaseline(state, project_id, agreed);
    return;
  }
  const before = getBaseline(state, project_id)?.agreedState ?? null;
  const entryBefore = (rid) =>
    (before?.recordings ?? []).find((r) => r && r.recording_id === rid) ?? null;
  const recordings = [];
  for (const recording of agreed.recordings) {
    const entry = stays.has(recording.recording_id)
      ? entryBefore(recording.recording_id)
      : recording;
    if (entry) recordings.push(entry);
  }
  for (const rid of stays) {
    if (rid == null || findRecordingById(agreed, rid)) continue;
    const entry = entryBefore(rid);
    if (entry) recordings.push(entry);
  }
  let meta = projectMetaSkeleton(agreed);
  if (stays.has(null)) {
    meta = holdsProjectAgreement(getBaseline(state, project_id))
      ? projectMetaSkeleton(before)
      : { project_id };
  }
  advanceBaseline(state, project_id, { ...meta, recordings });
}

/**
 * Settle the stored items of recordings the detector omits in a project that
 * differs elsewhere (sync-protocol SP-10): one equal on both sides and to its
 * entry, settled against that version, and one gone from both sides with no
 * entry, settled against none. Only the project's recordings with an item
 * stored before this cycle are read; the project's own unit is not.
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {object} local
 * @param {object} incoming
 * @param {import('./sync-types.js').UnitRef[]} storedRefs
 * @param {Set<import('./sync-types.js').UnitRef>} classified - this cycle's units
 * @returns {void}
 */
function settleOmittedEqualRecordings(state, local, incoming, storedRefs, classified) {
  // The detector omits a recording present on both sides only when it is
  // equal on both sides and to its entry, and one absent from both only when
  // it has no entry; it classifies every locked one (classifyProject). So such
  // a recording here is equal, or gone from both, and not locked. A recording
  // present on one side alone with no entry is local-new work: left alone.
  for (const unitRef of storedRefs) {
    if (classified.has(unitRef)) continue;
    const rid = getItem(state, unitRef)?.recording_id;
    if (rid == null) continue;
    const incomingRecording = findRecordingById(incoming, rid);
    const here = findRecordingById(local, rid) != null;
    if (incomingRecording && here) {
      settleEqualUnit(state, unitRef, digestRecording(incomingRecording));
    } else if (!incomingRecording && !here) {
      // Gone from both sides with no entry, so never classified.
      settleEqualUnit(state, unitRef, null);
    }
  }
}

/**
 * Clear a single recording from a project's Sync_Baseline. Used
 * to propagate a deletion: the recording is removed from the agreed state so it
 * is no longer considered last-agreed. A no-op when the project has no baseline.
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {string} recording_id
 * @returns {void}
 */
function clearRecordingFromBaseline(state, project_id, recording_id) {
  const existing = getBaseline(state, project_id);
  if (!existing || !existing.agreedState) return;
  const recordings = (existing.agreedState.recordings ?? []).filter(
    (r) => r && r.recording_id !== recording_id,
  );
  advanceBaseline(state, project_id, {
    ...projectMetaSkeleton(existing.agreedState),
    recordings,
  });
}

/**
 * A stored entry of kept versions as a list, oldest first: a single digest,
 * the shape an earlier client stored, is one kept version; anything else is
 * none.
 *
 * @param {unknown} stored
 * @returns {string[]}
 */
function asVersionList(stored) {
  if (typeof stored === 'string') return [stored];
  return Array.isArray(stored) ? stored : [];
}

/**
 * The digests of a project's baseline entries (sync-protocol SP-10), by unit
 * key ({@link unitKeyOf}); a unit with no entry has none. A recording's entry
 * is its copy in the project's agreed state, read through
 * {@link getRecordingBaselineDigests}; the project's own unit has one
 * when the agreed state carries the project's own fields, which a baseline
 * recorded through a recording's agreement alone does not.
 *
 * @param {import('./sync-types.js').BaselineRecord | null} baseline
 * @returns {Map<string, string>}
 */
function baselineDigestsOf(baseline) {
  const digests = getRecordingBaselineDigests(baseline);
  const agreed = baseline?.agreedState;
  if (holdsProjectAgreement(baseline)) digests.set(PROJECT_UNIT_KEY, digestProjectMetadata(agreed));
  return digests;
}

/**
 * The digests of the versions this client keeps of a unit (sync-protocol
 * SP-10), oldest first, or an empty list when it keeps none.
 *
 * @param {import('./sync-types.js').SyncState} state
 * @param {string} project_id
 * @param {string} unitKey - from {@link unitKeyOf}
 * @returns {string[]}
 */
function sentVersionsOf(state, project_id, unitKey) {
  return asVersionList(state.sentVersions?.[project_id]?.[unitKey]);
}

/**
 * Add the version this client is about to send to the unit's kept versions,
 * as SP-10 bounds them: the list becomes the oldest kept and this one.
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {{unitKey: string, digest: string}} sent - the unit ({@link unitKeyOf})
 *   and the digest of the version sent
 * @returns {void}
 */
function keepSentVersion(state, project_id, { unitKey, digest }) {
  const versions = sentVersionsOf(state, project_id, unitKey);
  if (versions.includes(digest)) return;
  if (!state.sentVersions) state.sentVersions = {};
  state.sentVersions[project_id] = {
    ...(state.sentVersions[project_id] ?? {}),
    [unitKey]: versions.length === 0 ? [digest] : [versions[0], digest],
  };
}

/**
 * Apply SP-10's drop rules to the kept versions of every project this cycle's
 * pull read; a project the pull did not read keeps them.
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {Map<string, object>} incomingById - this cycle's pulled projects
 * @param {(project_id: string) => boolean} wasRead - whether the pull read it
 * @returns {void}
 */
function forgetSettledSentVersions(state, incomingById, wasRead) {
  for (const [project_id, byUnit] of Object.entries(state.sentVersions ?? {})) {
    if (!wasRead(project_id)) continue;
    const incoming = incomingById.get(project_id) ?? null;
    const baselineDigests = baselineDigestsOf(getBaseline(state, project_id));
    const kept = {};
    for (const [unitKey, versions] of Object.entries(byUnit ?? {})) {
      let heldDigest;
      if (unitKey === PROJECT_UNIT_KEY) {
        if (incoming == null) continue;
        heldDigest = digestProjectMetadata(incoming);
      } else {
        const held = findRecordingById(incoming, unitKey);
        if (held == null) continue;
        heldDigest = digestRecording(held);
      }
      if (heldDigest === baselineDigests.get(unitKey)) continue;
      const list = asVersionList(versions);
      const at = list.indexOf(heldDigest);
      kept[unitKey] = at > 0 ? list.slice(at) : list;
    }
    if (Object.keys(kept).length > 0) state.sentVersions[project_id] = kept;
    else delete state.sentVersions[project_id];
  }
}

/**
 * Build the recoverable {@link import('./sync-types.js').UnitCopy} for ONE side
 * of a deferred Unit, at the Unit's own granularity:
 *
 *   - project-level Unit (`recording_id == null`) → the full
 *     {@link import('./sync-types.js').ProjectCopy} via {@link projectProjection};
 *   - recording-level Unit → the {@link import('./sync-types.js').RecordingCopy}
 *     for that recording within the side's project via {@link recordingProjection}.
 *
 * Returns `null` when the Unit is ABSENT on this side — either the whole project
 * is missing, or the project is present but the recording is gone. A `null` copy
 * is the faithful representation of a deletion side of a `deleted-remote-review`
 * Review or a `conflict-delete-vs-change` Conflict: there is no version to
 * retain on that side, and the downstream resolution/UI already treat a `null`
 * version as "deleted (no version on this side)".
 *
 * Every returned copy is an allowlisted projection (never raw server JSON), so
 * the idempotent store helpers can retain it as a deep, JSON-serializable copy.
 *
 * @param {object|null} sideProject - the local (or incoming) project for the Unit
 * @param {string|null} recording_id - the recording id, or null for a project Unit
 * @returns {import('./sync-types.js').UnitCopy|null}
 */
function unitCopyForSide(sideProject, recording_id) {
  if (sideProject == null) return null;
  if (recording_id == null) return projectProjection(sideProject);
  const recording = findRecordingById(sideProject, recording_id);
  return recording ? recordingProjection(recording) : null;
}

/**
 * The last-agreed version of ONE Unit, taken from its per-project Sync_Baseline,
 * at the Unit's own granularity:
 *
 *   - project-level Unit (`recording_id == null`) → the whole agreed
 *     {@link import('./sync-types.js').ProjectCopy};
 *   - recording-level Unit → the agreed {@link import('./sync-types.js').RecordingCopy}
 *     for that recording within the agreed project.
 *
 * Returns `null` when there is no baseline, no agreed state, or no agreed entry
 * for the recording. This is the `base` side of the fast-forward
 * ({@link isContentFastForward}) check the reconcile phase uses to decide whether
 * a `changed-incoming` version may be auto-applied: the incoming
 * version is auto-applied only when it holds every committed step record of
 * this last-agreed version unchanged and no other record under its uuid (a
 * true append-only fast-forward, sync-protocol SP-12).
 *
 * @param {import('./sync-types.js').BaselineRecord | null} baseline - the per-project baseline
 * @param {string|null} recording_id - the recording id, or null for a project Unit
 * @returns {import('./sync-types.js').UnitCopy|null}
 */
function baselineUnitCopy(baseline, recording_id) {
  const agreed = baseline?.agreedState;
  if (agreed == null) return null;
  if (recording_id == null) return agreed;
  return findRecordingById(agreed, recording_id);
}

/**
 * The kind of a unit this client keeps versions of (sync-protocol SP-10), read
 * against those versions; a pulled version equal to a kept one means the
 * server holds a version this client sent, unless the unit's review or
 * conflict is stored:
 *   - one here that the classifier reads as diverged moved here from its
 *     baseline entry, or has none, so it is local work;
 *   - a recording absent here that the classifier reads as brand-new, or as a
 *     delete-vs-change conflict, was deleted here: it is a deletion still to
 *     propagate, and with any other pulled version a delete-vs-change
 *     conflict (SP-11).
 * A project deleted here is classified at whole-project grain, where kept
 * versions are not read, so with no baseline it comes back (SP-13) and with a
 * baseline it is a deletion case (SP-9). Null for every other unit, whose kind
 * stands.
 *
 * @param {import('./sync-types.js').SyncState} state
 * @param {import('./sync-types.js').UnitClassification} classification
 * @returns {import('./sync-types.js').ClassKind | null}
 */
function kindFromSentVersions(state, classification) {
  const { kind, project_id, recording_id, unitRef, digestLocal, digestIncoming } = classification;
  const here = kind === 'diverged';
  const deletedHere =
    recording_id != null &&
    digestLocal == null &&
    (kind === 'brand-new' || kind === 'conflict-delete-vs-change');
  if (!here && !deletedHere) return null;
  const versions = sentVersionsOf(state, project_id, unitKeyOf(recording_id));
  if (versions.length === 0) return null;
  const stored = state.reviews?.[unitRef] || state.conflicts?.[unitRef];
  const sentThere = versions.includes(digestIncoming) && !stored;
  if (here) return sentThere ? 'changed-local-outgoing' : null;
  return sentThere ? 'deleted-local-clean' : 'conflict-delete-vs-change';
}

/**
 * Whether a change waits for a locked Unit, so that the cycle leaves something
 * out by leaving it alone: what it would be classified as without the lock is
 * a difference the cycle would act on. Nothing waits for a Unit both sides
 * agree on, nor for one left as it was here whose server version or deletion
 * the person declined.
 *
 * @param {import('./sync-types.js').SyncState} state
 * @param {import('./sync-types.js').UnitClassification} classification - of the locked Unit
 * @returns {boolean}
 */
function changeWaits(state, classification) {
  const { recording_id, unitRef, digestLocal, digestIncoming, digestBaseline } = classification;
  const kind = classifyUnit(digestLocal, digestIncoming, digestBaseline);
  if (kind === 'already-converged' || kind === 'deleted-both') return false;
  // A decline settles only a change made on the server alone (SP-18).
  if (kind !== 'changed-incoming' && kind !== 'deleted-remote-review') return true;
  const incoming = digestIncoming ?? incomingDismissalDigest(null, recording_id);
  return !isDismissedIncoming(state, unitRef, incoming);
}

/**
 * The kinds before which the agreements gathered so far for a project need not
 * be written. Every kind but one neither reads nor writes the project's
 * Sync_Baseline in a project that differs elsewhere, where an agreement on one
 * unit is gathered, not written, under `already-converged`. The exception is
 * `already-converged` for a project equal as a whole, which writes the
 * baseline directly (recordEqualProject); it is safe here only because the
 * detector returns that project-level unit alone (classifyProject, case 1), so
 * nothing has been gathered when it runs. Agreements gathered so far are
 * written before any other kind is reconciled.
 */
const LEAVES_BASELINE_ALONE = new Set([
  'already-converged',
  'changed-local-outgoing',
  'locked-skipped',
  'diverged',
  'conflict-delete-vs-change',
]);

/**
 * Run the Conflict_Detector over every Unit and apply ONLY the AUTOMATIC
 * outcomes, producing the merged-projects list. This replaces the legacy
 * server-wins merge whenever a durable `store` is supplied: instead of
 * overwriting local data with the server copy, each Unit is classified against
 * its Sync_Baseline and reconciled by what is provably safe to do without the
 * user.
 *
 * The reconciliation set is the union of project ids across the local projects,
 * the accepted pulled projects, and the recorded baselines — so a project absent
 * on one side but present in the baseline is still seen as a deletion case
 * rather than being missed. A local project with no baseline that is simply not
 * present on the server this cycle yields no classification and is kept as-is
 * (it has nothing inbound to reconcile and no agreed state marking a deletion).
 *
 * Automatic outcomes applied here:
 *   - `locked-skipped`        — excluded from the merge entirely: a locked
 *                               recording's incoming change, or the deletion of
 *                               a project that holds one, is neither applied
 *                               nor offered, and such a project is not pushed
 *                               back. Because the lock is only consulted this
 *                               cycle, the Unit becomes eligible again next
 *                               cycle.
 *   - `already-converged`     — advance/repair the baseline to the
 *                               confirmed-agreed state at the unit's grain: the
 *                               whole project's, unit by unit, when it is equal
 *                               on both sides; otherwise one recording's own
 *                               entry, or the project's own name and metadata
 *                               where the baseline holds an agreement on them.
 *                               A review stored for the unit is cleared, and a
 *                               conflict only when its version here is the
 *                               agreed one, the dismissal kept; a conflict that
 *                               stays leaves its unit's entry as it was, as
 *                               does any item of the project's own unit until
 *                               the whole project is equal (SP-10). The
 *                               items of recordings the detector omits as equal
 *                               to their entries are settled the same way.
 *                               Local is kept (it is content-identical to
 *                               incoming).
 *   - `brand-new`             — auto-add the Unit (a project appended whole, a
 *                               recording appended as a new sibling) and record
 *                               it in the baseline; a
 *                               failed add is isolated so the cycle continues.
 *   - `deleted-local-clean`: push the deletion. The Unit is absent locally,
 *                               so it is simply not re-added; a recording keeps
 *                               its baseline entry until a pull shows the server
 *                               no longer holds it. A recording deleted here
 *                               that the classifier reads as brand-new or as
 *                               a delete-vs-change conflict is this case when
 *                               its pulled version is a kept version (SP-10).
 *   - `deleted-both`: the deletion is agreed, so the Unit is cleared from
 *                               the baseline, unless a conflict stored for it
 *                               stays (SP-10), which keeps its entry.
 *   - `changed-local-outgoing`— a routine one-sided LOCAL change (local
 *                               differs from the server, which is still at
 *                               the last-agreed state or at a kept version,
 *                               SP-10):
 *                               kept as-is in the merged list so the local
 *                               version is pushed on the outbound phase, with NO
 *                               baseline advance — the baseline advances only
 *                               when a later pull confirms incoming == local.
 *
 * SETTINGS-GATED automatic outcomes (the orchestrator reads the client-local
 * reconciliation-policy settings here via {@link getSettings}; the classifier
 * itself stays settings-independent):
 *   - `changed-incoming`      — auto-applied (the incoming version replaces the
 *                               local one in the merged list, and the per-Unit
 *                               baseline advances to it) ONLY when
 *                               Auto-Accept-Updates is ON AND the incoming version
 *                               is a true fast-forward of the baseline — an
 *                               append-only step superset that changes nothing else
 *                               (via {@link isContentFastForward}); the
 *                               `unitRef` is reported in `autoAppliedUpdates`.
 * Otherwise — the setting is OFF, the
 *                               incoming version is NOT a fast-forward, or
 *                               the exact incoming version was previously dismissed
 *                               by a decline — a Review-and-Accept
 *                               item is recorded instead and local data is left
 *                               unchanged. A dismissed-incoming version is
 *                               neither auto-applied nor re-offered.
 *   - `deleted-remote-review` — auto-applied (the recording/project is removed
 *                               from the merged list and cleared from the baseline)
 *                               ONLY when Auto-Accept-Deletions is ON; the
 *                               `unitRef` is reported in `autoAppliedDeletions`.
 * The removed Unit stays recoverable
 *                               as the retained Sync_Baseline copy and Sync_Snapshot.
 *                               Otherwise — the setting is OFF, or the exact
 *                               deletion was previously dismissed — a
 *                               Review-and-Accept item is recorded and local data
 *                               is left unchanged.
 *
 * DEFERRED outcomes are recorded as durable, idempotent store items, never
 * auto-applied:
 *   - `changed-incoming` / `deleted-remote-review` → a Review-and-Accept item
 *     (`upsertReview`) holding the recoverable incoming version, recorded only
 *     when the settings-gated auto-apply above did NOT fire; the incoming change
 *     is never applied automatically.
 *   - `diverged` / `conflict-delete-vs-change` → a Conflict
 *     (`upsertConflict`) retaining BOTH the local and incoming versions. No
 *     setting ever auto-resolves these.
 * Both helpers are idempotent and keyed by `unitRef`, so re-detecting the same
 * Unit across repeated cycles keeps exactly ONE record (with mutual exclusion
 * between Review and Conflict) rather than accumulating duplicates. For every deferred Unit the LOCAL data is left unchanged in the
 * merged-projects list: the merged project keeps its local version and no
 * incoming change is applied. The deferred `unitRef`s are collected into the
 * returned `review`/`conflicts` arrays so the SyncResult counts reflect them.
 * No version is ever discarded except via resolution.
 *
 * @param {import('./sync-types.js').SyncState} state - loaded SyncState; its
 *   `baselines`, `reviews`, and `conflicts` maps are mutated in place as outcomes
 *   are applied. Read-only access to `settings` and `dismissedIncoming` drives the
 *   settings-gated auto-apply and dismissal honoring.
 * @param {object[]} localProjects - the local projects (never mutated)
 * @param {object[]} pulledProjects - the accepted pulled projects (incoming side)
 * @param {Set<string>} lockedRecordingIds - Locked_Recording ids to exclude
 * @param {Set<string>} pendingRecordingIds - ids of recordings holding Pending Actions
 * @param {{ manifestComplete: boolean, unread: string[] }} pullCoverage - what the
 *   pull could say: whether the manifest names every project the server
 *   holds, and the projects whose entry it read but did not accept. A project absent
 *   from `pulledProjects` for either reason is not one the server deleted
 *   (sync-protocol SP-8): it is left unclassified, its whole sync state
 *   untouched and its local version kept, and named in the returned `unread`
 *   so the push leaves it out.
 *
 * `heldBack` names every project this cycle classifies as absent on the
 * server without applying the deletion; the push leaves them out this cycle
 * (sync-protocol SP-13). `declined` names the units whose pulled version is
 * one the person declined (SP-18); the push assembly treats them as deferred.
 * `deletedHere` names the recordings this client deleted outside a conflict;
 * the push leaves them out, and that is a reason to write (SP-13).
 * `leftOut` names the locked recordings a change waits for (SP-7).
 *
 * @returns {{ mergedProjects: object[], leftOut: import('./sync-types.js').LeftOutRecording[], review: import('./sync-types.js').UnitRef[], conflicts: import('./sync-types.js').UnitRef[], autoAppliedUpdates: import('./sync-types.js').UnitRef[], autoAppliedDeletions: import('./sync-types.js').UnitRef[], heldBack: Set<string>, unread: Set<string>, declined: Set<string>, deletedHere: Set<string> }}
 */
function applyAutomaticOutcomes(
  state,
  localProjects,
  pulledProjects,
  lockedRecordingIds,
  pendingRecordingIds,
  pullCoverage,
) {
  // Deferral sets returned to the orchestrator so the SyncResult counts reflect
  // the Review-and-Accept and Conflict records produced this cycle.
  const review = [];
  const conflicts = [];
  // Settings-gated auto-apply sets (updates and deletions).
  const autoAppliedUpdates = [];
  const autoAppliedDeletions = [];
  // Locked recordings a change waits for, which this cycle leaves out.
  const leftOut = [];
  // Projects deleted on the server that this cycle keeps here; not pushed this cycle.
  const heldBack = new Set();
  // Projects the pull did not read this cycle; left unclassified, never pushed.
  const unread = new Set();
  // Units whose pulled version the person declined (SP-18): sent at that pulled
  // version, never at the local one, while the dismissal stands.
  const declined = new Set();
  // Recordings this client deleted outside a conflict (SP-13): left out of the
  // push, and a reason to write.
  const deletedHere = new Set();
  const listedButUnread = new Set(pullCoverage.unread);

  // The ORCHESTRATOR reads the client-local reconciliation-policy settings here
  // and applies the policy; the classifier stayed settings-independent.
  // A legacy or absent `settings` normalizes to both toggles OFF, so the default
  // behavior gates every incoming change and deletion for review.
  const settings = getSettings(state);

  // Ordered, lazily-cloned merged-projects structure seeded from local projects.
  // A project object is cloned (with a fresh recordings array) only when it is
  // actually modified, so untouched local projects — and their recordings — are
  // never mutated (sibling recordings stay byte-identical).
  const mergedById = new Map();
  const order = [];
  for (const project of localProjects) {
    mergedById.set(project.project_id, project);
    order.push(project.project_id);
  }
  const cloned = new Set();
  const getMutableProject = (project_id) => {
    let project = mergedById.get(project_id);
    if (!cloned.has(project_id)) {
      project = { ...project, recordings: [...(project.recordings ?? [])] };
      mergedById.set(project_id, project);
      cloned.add(project_id);
    }
    return project;
  };

  // Remove a recording from the merged project (used by an auto-applied server
  // deletion). A no-op when the project or recording is already absent locally.
  const removeRecordingFromMerged = (project_id, recording_id) => {
    if (!mergedById.has(project_id)) return;
    const merged = getMutableProject(project_id);
    merged.recordings = merged.recordings.filter((r) => r && r.recording_id !== recording_id);
  };

  // Replace (or append) a recording in the merged project with an incoming copy
  // (used by an auto-applied fast-forward update).
  const applyRecordingToMerged = (project_id, recordingCopy) => {
    const merged = mergedById.has(project_id) ? getMutableProject(project_id) : null;
    if (!merged) return;
    const idx = merged.recordings.findIndex(
      (r) => r && r.recording_id === recordingCopy.recording_id,
    );
    if (idx >= 0) merged.recordings[idx] = recordingCopy;
    else merged.recordings.push(recordingCopy);
  };

  // Union of project ids: local first, then pulled, then baseline-only.
  const localById = new Map(localProjects.map((p) => [p.project_id, p]));
  const incomingById = new Map(pulledProjects.map((p) => [p.project_id, p]));
  // Whether this cycle's pull read the project: it returned it, or a complete
  // manifest that does not list it says the server does not hold it.
  const wasRead = (project_id) =>
    incomingById.has(project_id) ||
    (pullCoverage.manifestComplete && !listedButUnread.has(project_id));

  const projectIds = [];
  const seen = new Set();
  const addId = (id) => {
    if (id != null && !seen.has(id)) {
      seen.add(id);
      projectIds.push(id);
    }
  };
  for (const p of localProjects) addId(p.project_id);
  for (const p of pulledProjects) addId(p.project_id);
  for (const id of Object.keys(state.baselines ?? {})) addId(id);

  // The units of each project with a review or conflict stored before this
  // cycle: a pull that finds such a unit equal on both sides settles its item
  // (SP-10). Only these units are read for it, never every equal recording.
  const locked = lockedRecordingIds instanceof Set ? lockedRecordingIds : new Set();
  const storedRefs = new Map();
  for (const map of [state.reviews, state.conflicts]) {
    for (const [unitRef, item] of Object.entries(map ?? {})) {
      if (!item) continue;
      if (!storedRefs.has(item.project_id)) storedRefs.set(item.project_id, []);
      storedRefs.get(item.project_id).push(unitRef);
    }
  }
  const storedRefsOf = (project_id) => storedRefs.get(project_id) ?? [];

  for (const project_id of projectIds) {
    const local = localById.get(project_id) ?? null;
    const incoming = incomingById.get(project_id) ?? null;
    const baseline = getBaseline(state, project_id);

    // Absent from the pull without the server saying it is gone: no complete
    // manifest to say so, or listed but not accepted. Nothing is compared.
    if (!wasRead(project_id)) {
      unread.add(project_id);
      continue;
    }

    const classifications = classifyProject(local, incoming, baseline, lockedRecordingIds);

    // Units this project agrees on in a project that differs elsewhere,
    // written with one baseline write (recordAgreements). They are written
    // before any outcome that reads or writes the baseline, so each lands in
    // the order the per-unit writes would give.
    let agreements = null;
    const writeAgreements = () => {
      if (agreements) recordAgreements(state, project_id, agreements);
      agreements = null;
    };
    const agreed = () => (agreements ??= { meta: null, recordings: [] });

    for (const classification of classifications) {
      const { recording_id, unitRef } = classification;
      const kind = kindFromSentVersions(state, classification) ?? classification.kind;
      if (!LEAVES_BASELINE_ALONE.has(kind)) writeAgreements();

      switch (kind) {
        case 'already-converged': {
          // Local is kept unchanged: it is content-identical to incoming.
          if (
            recording_id == null &&
            local &&
            incoming &&
            digestProject(local) === digestProject(incoming)
          ) {
            // Project-level agreement (both sides fully equal). Advance/repair
            // the baseline to the confirmed-agreed state, unit by unit: an
            // conflict that stays keeps its unit's entry (SP-10).
            recordEqualProject(state, project_id, incoming, storedRefsOf(project_id), locked);
          } else {
            // A unit equal on both sides in a project that differs elsewhere.
            // Its stored review or conflict is settled (settleEqualUnit); one
            // that stays leaves its entry as it was, for the person's decision
            // to settle. The project's own unit retains the whole project, so
            // its item stays until the whole project is equal (SP-10).
            const itemSettled =
              recording_id == null
                ? !awaitsDecision(state, unitRef)
                : settleEqualUnit(state, unitRef, classification.digestIncoming);
            if (!itemSettled) {
              // Left as it was, entry and item.
            } else if (recording_id == null) {
              // The project's own name and metadata: record the agreement on
              // that unit alone, every recording's entry untouched (SP-10).
              // Its kept versions settle below, against this entry.
              agreed().meta = incoming;
            } else {
              // One recording: record the agreement on that recording alone,
              // its siblings' entries untouched (SP-10). Its kept versions
              // settle below, against this entry.
              const agreedRecording = findRecordingById(incoming, recording_id);
              if (agreedRecording) {
                agreed().recordings.push(recordingProjection(agreedRecording));
              }
            }
          }
          break;
        }

        case 'brand-new': {
          if (recording_id == null) {
            // Brand-new project: auto-add it whole and record it as agreed.
            // The baseline write is done first because its deep
            // clone is the only step that can fail; isolating that failure keeps
            // a single bad Unit from aborting the cycle.
            try {
              const added = projectProjection(incoming);
              advanceBaseline(state, project_id, added);
              if (!mergedById.has(project_id)) {
                mergedById.set(project_id, added);
                order.push(project_id);
              }
            } catch {
              // Leave this Unit unsynced and continue with the rest.
            }
          } else {
            // Brand-new recording within an existing local project: append it as
            // a new sibling and record it in the baseline. Sibling
            // recordings are untouched.
            const incomingRecording = findRecordingById(incoming, recording_id);
            if (incomingRecording) {
              try {
                const recordingCopy = recordingProjection(incomingRecording);
                recordRecordingInBaseline(state, project_id, recordingCopy);
                const merged = getMutableProject(project_id);
                if (!merged.recordings.some((r) => r && r.recording_id === recording_id)) {
                  merged.recordings.push(recordingCopy);
                }
              } catch {
                // Isolate the failed add; the rest of the cycle proceeds.
              }
            }
          }
          break;
        }

        case 'deleted-local-clean': {
          // A deletion here the server has not seen yet. The Unit is absent
          // locally, so there is nothing to remove from the merged list: the
          // work is to NOT re-add it and to push it. A recording keeps its
          // baseline entry until a pull shows the server no longer holds it
          // (SP-10), so a push that fails is sent again on the next cycle.
          if (recording_id == null) {
            if (state.baselines) delete state.baselines[project_id];
          } else {
            deletedHere.add(unitRef);
          }
          break;
        }

        case 'deleted-both': {
          // Gone on both sides: the deletion is agreed, so the Unit is cleared
          // from the baseline and is no longer considered last-agreed.
          if (recording_id == null) {
            if (state.baselines) delete state.baselines[project_id];
          } else if (settleEqualUnit(state, unitRef, null)) {
            // Its stored review or conflict, if any, is settled as on any
            // equal pull; one that stays keeps the entry (SP-10).
            clearRecordingFromBaseline(state, project_id, recording_id);
          }
          break;
        }

        case 'locked-skipped':
          // Excluded from the merge this cycle: a locked recording, or a whole
          // project that holds one and is absent on a side. No change is
          // applied or offered; the Unit becomes eligible next cycle once the
          // lock is gone. Named in the result where a change waits for it (SP-7).
          if (changeWaits(state, classification)) {
            const held =
              recording_id == null
                ? (local?.recordings ?? []).filter((r) => r && locked.has(r.recording_id))
                : [
                    findRecordingById(local, recording_id) ??
                      findRecordingById(incoming, recording_id),
                  ];
            for (const rec of held) {
              leftOut.push({
                project_id,
                recording_id: rec.recording_id,
                projectName: (local ?? incoming).name,
                recordingName: rec.name,
                reason: pendingRecordingIds.has(rec.recording_id) ? 'pending-actions' : 'open',
                wholeProject: recording_id == null,
              });
            }
          }
          break;

        case 'changed-local-outgoing': {
          // A routine ONE-SIDED local change: the local version differs from
          // the server's, which is still at the last-agreed baseline or at a
          // kept version (SP-10). It is an
          // AUTOMATIC, non-deferred outcome — never a Review or a
          // Conflict — so nothing is recorded in the store. The local version is
          // already present unchanged in the merged-projects list, which is what
          // the push phase sends, so this Unit's local edit reaches the server
          // automatically. The baseline is deliberately NOT advanced here: a push
          // is not confirmation of mutual agreement, so the baseline advances only
          // when a later pull confirms incoming == local.
          //
          // The per-unit conflict-aware push assembly reads
          // this classification's effect: the recording stays at its LOCAL
          // version in the merged list, which the assembly sends on the wire as
          // the "push the local version" case. Leaving the merged list and
          // baseline untouched here is the correct behavior.
          break;
        }

        // ── Reconcile outcomes for local-unchanged incoming change / deletion ──
        // These two cases are LOCAL-UNCHANGED (only the server side moved), so
        // the client-local reconciliation-policy settings decide auto-apply vs
        // defer. The settings affect ONLY these cases —
        // they never auto-resolve a `diverged` or `conflict-delete-vs-change`
        // Unit (handled below). When NOT auto-applied, the Unit becomes a
        // durable, idempotent Review-and-Accept item keyed by `unitRef`
        // (single record per Unit, Review/Conflict mutual exclusion)
        // and LOCAL data is left unchanged in the merged list.

        case 'changed-incoming': {
          // An incoming change to a recording whose LOCAL copy is unchanged since
          // the baseline. The incoming version is retained (the local one
          // is untouched). A version previously DISMISSED by a decline of the
          // exact same incoming version is never re-offered NOR auto-applied:
          // it is dropped from this cycle's attention entirely.
          const incomingCopy = unitCopyForSide(incoming, recording_id);
          if (isDeclinedIncoming(state, unitRef, incomingCopy, recording_id)) {
            // The user already declined this exact incoming version — keep local
            // unchanged and do not re-offer. A DIFFERENT incoming version
            // would not match the recorded digest and would be classified afresh.
            // The push sends the declined version, never local over it (SP-13).
            declined.add(unitRef);
            break;
          }

          // Auto-apply ONLY when Auto-Accept-Updates is ON AND the incoming
          // version is a true fast-forward of the baseline — its step history is
          // an append-only superset AND it changes nothing else.
          // The "nothing else" clause matters: a server-side RENAME or metadata
          // edit leaves the step history identical (a trivial superset), so a
          // step-only fast-forward check would silently auto-apply it; a pure
          // rename adds nothing to history, so it is held for Review even with
          // the setting ON — only step appends are adopted silently.
          //
          // The fast-forward predicate is a STEP-HISTORY concept, so auto-apply
          // is scoped to RECORDING-level units. A project-level `changed-incoming`
          // is a project-metadata change (its recordings are reconciled as their
          // own Units); auto-applying it would mean replacing the whole project
          // and could clobber a sibling recording's independent outcome, so it
          // always defers to Review.
          const base = baselineUnitCopy(baseline, recording_id);
          const isFastForward = recording_id != null && isContentFastForward(base, incomingCopy);
          if (settings.autoAcceptUpdates && isFastForward) {
            // Adopt the incoming recording into the merged list and advance the
            // per-Unit baseline to it — siblings untouched.
            applyRecordingToMerged(project_id, incomingCopy);
            recordRecordingInBaseline(state, project_id, incomingCopy);
            // Adopting the incoming completes resolution of this Unit, so return
            // it to NONE — clearing any Review or Conflict deferred in a prior
            // cycle. Without this a pre-existing Review lingers and its attention
            // badge never clears (deriveIndicators reads state.reviews
            // unconditionally), until the user manually accepts an idempotent no-op.
            clearItem(state, unitRef);
            autoAppliedUpdates.push(unitRef);
          } else {
            // Defer: Auto-Accept-Updates OFF, a non-fast-forward change, or a
            // project-metadata change. Record a Review item retaining
            // the incoming version; local data is untouched.
            upsertReview(state, unitRef, incomingCopy);
            review.push(unitRef);
          }
          break;
        }

        case 'deleted-remote-review': {
          // A server-side deletion of a Unit whose LOCAL copy is unchanged since
          // the baseline. The incoming side is absent, so there is no
          // incoming version to retain — a declined deletion is keyed by the
          // stable deletion sentinel.
          const deletionDigest = incomingDismissalDigest(null, recording_id);
          if (isDismissedIncoming(state, unitRef, deletionDigest)) {
            // The user already declined this server deletion — keep local and do
            // not re-offer. A recording kept this way is deferred, so the push
            // leaves it out (SP-13); a project kept this way is held back below.
            if (recording_id != null) declined.add(unitRef);
            break;
          }

          if (settings.autoAcceptDeletions) {
            // Auto-apply the deletion: remove the Unit from the
            // merged list and clear it from the baseline. The removed Unit stays
            // recoverable as the retained Sync_Baseline copy (read BEFORE the
            // clear) and the Sync_Snapshot, so no authored work is lost.
            if (recording_id == null) {
              // Whole-project deletion: drop the project from the merged list and
              // clear its baseline.
              if (mergedById.has(project_id)) {
                mergedById.delete(project_id);
                const idx = order.indexOf(project_id);
                if (idx >= 0) order.splice(idx, 1);
              }
              if (state.baselines) delete state.baselines[project_id];
              forgetProject(state, project_id);
            } else {
              removeRecordingFromMerged(project_id, recording_id);
              clearRecordingFromBaseline(state, project_id, recording_id);
            }
            // Adopting the deletion resolves this Unit, so return it to NONE,
            // clearing any deferred Review or Conflict carried from a prior cycle
            // (same lingering-badge fix as the update path above).
            clearItem(state, unitRef);
            autoAppliedDeletions.push(unitRef);
          } else {
            // Defer the deletion to Review-and-Accept. The incoming side
            // is absent, so the retained copy is null — the resolution/UI already
            // represent a null version as "deleted".
            upsertReview(state, unitRef, null);
            review.push(unitRef);
          }
          break;
        }

        case 'diverged':
        case 'conflict-delete-vs-change': {
          // Conflict: both sides moved, or a delete-vs-change case.
          // BOTH the local and incoming versions are retained in
          // recoverable form so neither is lost while resolution is deferred;
          // for a delete-vs-change Unit the deletion side is absent, so
          // that side's retained copy is null (the deletion is itself the
          // version on that side). Local data stays unchanged in the merged list
          // until the user resolves.
          const localCopy = unitCopyForSide(local, recording_id);
          const incomingCopy = unitCopyForSide(incoming, recording_id);
          upsertConflict(state, unitRef, localCopy, incomingCopy);
          conflicts.push(unitRef);
          break;
        }

        default:
          break;
      }
    }

    writeAgreements();

    // A project that differs elsewhere: settle the items of recordings the
    // detector omitted as equal to their entries. Read only for a project with
    // an item stored; one equal as a whole was settled above.
    if (local && incoming && storedRefsOf(project_id).length > 0) {
      const classified = new Set(classifications.map((c) => c.unitRef));
      if (digestProject(local) !== digestProject(incoming)) {
        settleOmittedEqualRecordings(state, local, incoming, storedRefsOf(project_id), classified);
      }
    }

    // A project this cycle classifies as absent on the server (a project-level
    // outcome with nothing incoming) is not pushed by this cycle (SP-13). One
    // whose deletion was applied is no longer in the merged list, so naming it
    // here is moot; one the person kept by resolving its deletion has no
    // baseline, so it is not classified this way and is pushed as local work.
    if (incoming == null && classifications.some((c) => c.recording_id == null)) {
      heldBack.add(project_id);
    }
  }

  forgetSettledSentVersions(state, incomingById, wasRead);

  const mergedProjects = order.map((id) => mergedById.get(id));
  return {
    mergedProjects,
    leftOut,
    review,
    conflicts,
    autoAppliedUpdates,
    autoAppliedDeletions,
    heldBack,
    unread,
    declined,
    deletedHere,
  };
}

/**
 * Execute a full sync cycle in the pull-first order sync-protocol SP-6 states,
 * with this client's own stages inside it: pre-flight gate → pull + snapshot →
 * reconcile → persist → push. 401/403 on any request halts the cycle.
 *
 * Before any transport work, a **pre-flight live-work gate** runs — the halting
 * protections of sync-protocol SP-7, which block rather than warn:
 * `haltReason: 'capture-active'` while capture is active, and
 * `haltReason: 'pending-actions-unprotected'` for a recording holding
 * uncommitted Pending Actions without being locked. SP-7's remaining protection
 * excludes rather than halts: the locked set is established here alongside these
 * two and takes effect where that clause's own bullet places it, at the inbound
 * merge — threaded into the detection phase below. The gate runs only when a
 * `liveState` adapter is supplied; callers that do not pass one (the original
 * 5-argument form) keep the prior behavior unchanged.
 *
 * The `store` adapter drives the reconciliation phase. When a `store` is
 * supplied, the legacy server-wins merge is replaced by GRADED DETECTION: each
 * accepted pulled payload is first landed into a retained `Sync_Snapshot` keyed
 * by `project_id`, then `classifyProject` classifies every Unit against
 * its Sync_Baseline and only the AUTOMATIC outcomes are applied — auto-add a
 * brand-new project/recording and record it in the baseline;
 * advance/repair the baseline on confirmed agreement; settle a clean
 * local/agreed deletion (a recording's deletion is pushed; a project's stays
 * on the server, SP-13); and skip
 * locked recordings entirely, which makes them eligible again next
 * cycle. Deferred outcomes are recorded as durable, idempotent store
 * items and surfaced in the result counts: `changed-incoming` /
 * `deleted-remote-review` become Review-and-Accept items and `diverged` /
 * `conflict-delete-vs-change` become Conflicts, each kept as a single record per
 * Unit across repeated cycles. No
 * incoming change is ever auto-applied and local data is preserved unchanged for
 * a deferred Unit. When NO `store` is supplied
 * (the original 5-argument callers), the prior server-wins merge is preserved
 * unchanged for backward compatibility. The store is read and written ONLY in
 * the reconcile phase, which runs AFTER a successful pull and BEFORE any push.
 * An auth halt on the pull therefore returns before the store is touched and
 * preserves all existing baselines, conflicts, and reviews; a push
 * runs only after reconcile + persist complete without halting, so an
 * auth halt on the push happens after the store has already been persisted and
 * likewise preserves all durable state.
 *
 * **Abort / block with state preserved.** The detection phase and
 * its persist are wrapped so the cycle can never leave a PARTIAL state. Because
 * `applyAutomaticOutcomes` mutates only the in-memory `state` and `saveSyncState`
 * is the sole persistence point, any throw before the save — whether a version
 * that cannot be retained while recording a Conflict (`upsertConflict`'s deep
 * clone throws) or an unexpected internal failure in detection —
 * aborts/blocks the whole sync: it returns `halted: true` with
 * `haltReason: 'internal-error'`, the store untouched (all baselines, snapshots,
 * conflicts, and reviews preserved), and the unchanged `localProjects` handed
 * back (no partial merge). This is the "when in doubt, preserve and block"
 * backstop — the store transitions atomically from its prior state to the
 * fully-reconciled state, or not at all.
 *
 * **Reported counts.** The returned `SyncResult` reports the sets the
 * cycle actually produced: `pushed` / `pulled` project ids, `mismatched`
 * (stamp-incompatible skips) and `errors` (incl. schema-invalid) per-project, and
 * the `review` / `conflicts` `unitRef`s recorded this cycle.
 *
 * **Gating parity.** `sync()` has a SINGLE code path regardless of
 * how it was triggered — there is no manual-vs-automatic branch — so the
 * Locked_Recording exclusion and the Capture_Active halt apply identically to
 * manually and automatically triggered cycles. The whole reconciliation
 * path (transport, detection, push, brand-new auto-add) is non-interactive: it
 * invokes no user-input hook, so automatic operations complete without user
 * interaction, and an incoming change to an existing recording is only
 * ever DEFERRED to a durable Review/Conflict, never adopted here;
 * adoption happens solely in the separate, user-driven resolution workflow.
 *
 * @param {string} serverUrl - base URL of the sync server
 * @param {string|null} apiKey - Bearer token, or null for unauthenticated
 * @param {object[]} localProjects - array of local project objects (full shape)
 * @param {object} schema - composed platform schema (for the docent_format stamp on push)
 * @param {(data: unknown) => boolean & { errors?: object[] }} validator -
 *   generated platform validator applied to each pulled payload
 * @param {import('./sync-types.js').SyncStore} [store] - durable conflict-handling
 *   state adapter; when supplied, drives snapshot retention + graded detection
 * @param {import('./sync-types.js').LiveState} [liveState] - the host's live
 *   work: the gate's signals (capture active, locked recordings, recordings
 *   holding pending actions), and, where the host provides them, `holdStep`
 *   (holds the host's model off for the reconcile step; a hold that fails
 *   halts the cycle as an internal failure), `readLocal` (the local projects
 *   as they stand in the step) and `adopt` (puts the merge in their place).
 *   When omitted, the pre-flight gate is skipped and prior behavior is
 *   preserved.
 * @returns {Promise<{result: SyncResult, projects: object[]}>}
 */
export async function sync(serverUrl, apiKey, localProjects, schema, validator, store, liveState) {
  localProjects = projectsOf(localProjects);
  const allErrors = [];
  const allMismatched = [];

  // 0. Pre-flight live-work gate. Runs before any transport so
  // a gate is a hard block, not an advisory check. Skipped entirely when no
  // liveState adapter is supplied, preserving the original 5-argument behavior.
  // The computed Locked_Recording set is threaded into the detection phase so
  // locked recordings are excluded from the inbound merge.
  let lockedRecordingIds = new Set();
  let pendingRecordingIds = new Set();
  if (liveState) {
    const gate = evaluatePreflightGate(liveState);
    if (gate.halted) {
      return haltedCycle(gate.haltReason, allErrors, allMismatched, localProjects);
    }
    lockedRecordingIds = gate.lockedRecordingIds;
    pendingRecordingIds = gate.pendingRecordingIds;
  }

  // The stamp this client expects on any project it accepts. Derived from its
  // own composed schema (the single source of truth), so it can never drift.
  const localStamp = stampFromSchema(schema);

  // 1. Pull phase. Pull-first is the precondition for detecting a
  // concurrent server change: the pull observes the server state BEFORE this
  // client's push can overwrite it, so a divergence can be classified instead of
  // being silently last-write-wins clobbered. A 401/403 here HALTS the cycle
  // before any reconcile or push runs, so the durable `store` is never touched
  // and ALL existing baselines, Conflicts, and Review-and-Accept items are
  // preserved exactly as they were.
  const pullResult = await pullProjects(serverUrl, apiKey, validator, localStamp);
  allErrors.push(...pullResult.errors);
  allMismatched.push(...pullResult.mismatched);

  if (pullResult.halted) {
    return haltedCycle('auth', allErrors, allMismatched, localProjects);
  }

  // 2. Reconcile pulled projects into the local list.
  //
  // Two paths, selected by whether a durable `store` adapter is supplied:
  //
  //   • NO store (the original 5-argument callers) — the legacy server-wins
  //     merge is preserved verbatim: a pulled project with a matching id
  //     replaces the local one, a new id is appended. There is nowhere to retain
  //     a Sync_Baseline or a Sync_Snapshot without a store, so this path keeps
  //     the prior behavior unchanged for backward compatibility.
  //
  //   • WITH a store — GRADED DETECTION replaces server-wins. The pull is first
  //     landed into retained Sync_Snapshots, then `classifyProject`
  //     classifies every Unit against its Sync_Baseline and the AUTOMATIC
  //     outcomes are applied (auto-add brand-new, advance/repair the baseline on
  //     agreement, settle a clean deletion (a recording's is pushed, a project's
  //     stays on the server, SP-13), skip locked recordings). Local
  //     work is never blindly overwritten; deferred outcomes are recorded as
  //     durable, idempotent Review-and-Accept / Conflict store items (their
  //     unitRefs returned in `review`/`conflicts`) and leave local data
  //     untouched until the user resolves.
  //     The store is touched ONLY here, after a successful pull and before any
  //     push, so an auth halt on the pull returns before this point and
  //     preserves all existing baselines/conflicts/reviews.
  //     A project the pull did not accept never reaches `pullResult.projects`,
  //     so it is never snapshotted; reconcile is told which listed projects
  //     those are, and whether the manifest names every project the server
  //     holds, so it leaves them, and any project absent from an incomplete
  //     manifest, unclassified instead of reading their absence as a server
  //     deletion (SP-8).
  const pulled = pullResult.projects.map((p) => p.project_id);

  let mergedProjects;
  let review = [];
  let conflicts = [];
  let autoAppliedUpdates = [];
  let autoAppliedDeletions = [];
  let leftOut = [];
  // The per-project conflict-aware push assembly and the list of
  // projects that actually have something to write. Built in the store
  // path below from the reconciled `state`, before it is persisted, so the
  // deferred/locked version-selection reads the state the reconcile phase saves. Left
  // null/undefined for the legacy no-store path, which pushes whole local
  // projects unchanged.
  let assemblyByProjectId = null;
  let projectsToPush;

  if (store) {
    // The reconcile step (SP-6). A host that runs other work on its model
    // between awaits holds it off for the step's length (`holdStep`); from the
    // store read to the start of the persist nothing awaits but the read
    // itself, so no action of the person comes between the read of the local
    // work and the adoption of the merge.
    //
    // The step writes all or nothing (SP-19). A hold that fails, a version
    // that cannot be retained while a Conflict is recorded (`upsertConflict`'s
    // deep clone throws), and any other throw before the save end the cycle
    // as an internal failure: `saveSyncState`
    // is the one write of the sync state, so every baseline, snapshot,
    // conflict and review stays as it was, the host's projects are put back as
    // the step read them where the merge was already adopted, and nothing is
    // pushed.
    let releaseStep;
    try {
      releaseStep = liveState?.holdStep ? await liveState.holdStep() : null;
    } catch (err) {
      logStoppedCycle(err);
      return haltedCycle('internal-error', allErrors, allMismatched, localProjects);
    }
    let adopted = false;
    try {
      const state = await loadSyncState(store);
      // The local work and the live-work state as they stand now.
      if (liveState?.readLocal) localProjects = projectsOf(liveState.readLocal());
      if (liveState) {
        const stepGate = evaluatePreflightGate(liveState);
        if (stepGate.halted) {
          return haltedCycle(stepGate.haltReason, allErrors, allMismatched, localProjects);
        }
        lockedRecordingIds = stepGate.lockedRecordingIds;
        pendingRecordingIds = stepGate.pendingRecordingIds;
      }
      // 3a. Snapshot retention — keep every accepted incoming version
      // recoverable before any reconciliation touches the merged list.
      retainSnapshots(state, pullResult.projects);
      // 3b. Detection + automatic outcomes. Mutates the
      // baselines in `state` as agreements/additions/deletions are applied.
      const outcome = applyAutomaticOutcomes(
        state,
        localProjects,
        pullResult.projects,
        lockedRecordingIds,
        pendingRecordingIds,
        pullResult,
      );
      mergedProjects = outcome.mergedProjects;
      review = outcome.review;
      conflicts = outcome.conflicts;
      autoAppliedUpdates = outcome.autoAppliedUpdates;
      autoAppliedDeletions = outcome.autoAppliedDeletions;
      leftOut = outcome.leftOut;
      const { heldBack, unread, declined, deletedHere } = outcome;
      // What an earlier cycle left out of a project this one did not read
      // still waits, so it stays named in the state (SP-7).
      state.leftOut = [...leftOut, ...state.leftOut.filter((item) => unread.has(item.project_id))];

      // 3c. Per-unit conflict-aware push assembly. Built
      // here, from the reconciled `state`, so the push phase
      // (which runs after this block, where `state` is out of scope) has the
      // pre-resolved payload parts. For each reconciled project, assemble its
      // payload by SP-13 against this cycle's pull of it, and decide whether
      // the project has anything to write:
      //   - a project AUTO-ADDED from the server this cycle (present in the
      //     merged list but NOT among the local projects, e.g. a brand-new-remote
      //     project) is exactly what this client just pulled — it carries
      //     nothing locally authored — so it is never re-pushed;
      // and
      //   - a project whose payload equals its pulled version
      //     (`writeNeeded === false`) has nothing to write and is skipped.
      // Every project that survives carries at least one local unit and is
      // pushed at its per-unit assembly.
      assemblyByProjectId = new Map();
      const localProjectIds = new Set(localProjects.map((p) => p.project_id));
      const pulledById = new Map(pullResult.projects.map((p) => [p.project_id, p]));
      projectsToPush = [];
      for (const project of mergedProjects) {
        const assembly = buildProjectPushAssembly(state, project, lockedRecordingIds, {
          pulled: pulledById.get(project.project_id) ?? null,
          declined,
          deletedHere,
        });
        // Skip a project that was auto-added from the server (nothing local to
        // send) or whose payload equals its pulled version.
        if (!localProjectIds.has(project.project_id) || !assembly.writeNeeded) continue;
        // A project the server deleted that this cycle keeps here, or one the
        // pull did not read: neither is pushed this cycle.
        if (heldBack.has(project.project_id) || unread.has(project.project_id)) continue;
        // Each payload is fixed here (SP-13): a copy, so what the person
        // changes in the adopted projects while the push runs is not sent,
        // and the version kept below is the version sent.
        assemblyByProjectId.set(
          project.project_id,
          deepCopy({ projectMeta: assembly.projectMeta, recordings: assembly.recordings }),
        );
        projectsToPush.push(deepCopy(project));
        // Keep the version sent of each unit at its version here other than
        // its baseline entry (`toKeep`), so that before a pull confirms it,
        // an edit here is read as local work and a recording deleted here as
        // a deletion still to propagate (SP-10). Kept before the push: a push
        // whose answer is lost may still have reached the server.
        for (const sent of assembly.toKeep) keepSentVersion(state, project.project_id, sent);
      }

      // 3d. Persist ONLY on success. Reached only when detection and assembly
      // completed without a throw, so the store transitions atomically from
      // its prior state to the fully-reconciled state, never a partial write.
      // The host takes the merge in first, still inside the step, so a store
      // that writes the host's projects with the sync state writes the
      // projects of this step. A persist that fails puts the projects read
      // back in place (below).
      if (liveState?.adopt) {
        liveState.adopt(mergedProjects);
        adopted = true;
      }
      await saveSyncState(store, state);
    } catch (err) {
      logStoppedCycle(err);
      // Nothing was written and nothing pushed: put back what the step read.
      if (adopted) liveState.adopt(localProjects);
      return haltedCycle('internal-error', allErrors, allMismatched, localProjects);
    } finally {
      releaseStep?.();
    }
  } else {
    // Legacy server-wins merge (no durable store available): same project_id
    // replaces the local one, a new project_id is appended. With no store there
    // is no per-unit assembly and no deferral state, so the whole merged list is
    // pushed as before (the original 5-argument behavior is preserved).
    mergedProjects = [...localProjects];
    for (const pulledProject of pullResult.projects) {
      const localIndex = mergedProjects.findIndex((p) => p.project_id === pulledProject.project_id);
      if (localIndex >= 0) {
        mergedProjects[localIndex] = pulledProject;
      } else {
        mergedProjects.push(pulledProject);
      }
    }
    projectsToPush = localProjects;
  }

  // 3. Push phase. Runs ONLY after the pull and
  // reconcile phases of the same cycle completed without halting —
  // pulling and reconciling first is what lets a concurrent server change be
  // detected and deferred before this client's push, instead of being silently
  // overwritten.
  //
  // The push is a whole-project write that REPLACES the stored copy
  // (sync-protocol SP-4), so the payload is assembled PER-UNIT rather than
  // re-sending raw local edits:
  //   - a pushable recording (clean-local-new, `changed-local-outgoing`,
  //     `already-converged`, or an auto-applied incoming version) is sent at its
  //     LOCAL/merged version, so the local edit reaches the server; and
  //   - a deferred (Review, Conflict or declined) or Locked recording is sent at
  //     its version in this cycle's pull, NOT its un-reconciled local edits, so
  //     the whole-project write cannot clobber a server change this client has
  //     not adopted.
  // Which recordings the payload leaves out is SP-13's rule (see
  // buildProjectPushAssembly). The lock excludes the *inbound* merge (the
  // reconcile phase above), not a locked recording's *outbound* presence while
  // the server holds it.
  //
  // Only projects with something to write are pushed: a project
  // auto-added from the server this cycle, or one whose payload equals its
  // pulled version, is skipped rather
  // than re-sending an unchanged payload. `projectsToPush` and
  // `assemblyByProjectId` were computed in the reconcile block from the
  // reconciled `state` it persisted (which is out of scope here); the legacy
  // no-store path leaves the assembly null and pushes the local projects whole.
  //
  // Push reads only committed `recording.steps`; Pending Actions live in a
  // separate store and are never part of the payload.
  //
  // Push never advances the Sync_Baseline. A push is not confirmation of mutual
  // agreement — a concurrent client may overwrite the pushed state before this
  // client observes it — so the baseline persisted in the reconcile phase above
  // is intentionally left untouched here; the baseline advances only on a
  // pull-confirmed agreement or an adoption.
  const pushResult = await pushProjects(
    serverUrl,
    apiKey,
    projectsToPush,
    schema,
    assemblyByProjectId,
  );
  allErrors.push(...pushResult.errors);

  if (pushResult.halted) {
    // Auth failure on the push. The pull and reconcile already completed
    // and the store was already persisted, so all durable state is
    // preserved; the merged projects reflect the completed reconciliation. We
    // simply halt and report what was pulled and deferred this cycle.
    return {
      result: {
        pushed: pushResult.pushed,
        pulled,
        errors: allErrors,
        mismatched: allMismatched,
        review,
        conflicts,
        autoAppliedUpdates,
        autoAppliedDeletions,
        leftOut,
        halted: true,
        haltReason: 'auth',
      },
      projects: mergedProjects,
    };
  }

  return {
    result: {
      pushed: pushResult.pushed,
      pulled,
      errors: allErrors,
      mismatched: allMismatched,
      review,
      conflicts,
      autoAppliedUpdates,
      autoAppliedDeletions,
      leftOut,
      halted: false,
      haltReason: null,
    },
    projects: mergedProjects,
  };
}
