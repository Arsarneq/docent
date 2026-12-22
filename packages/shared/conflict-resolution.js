/**
 * conflict-resolution.js — User-gated outcome application (Conflict_Resolution)
 *
 * The resolution half of the conflict-handling feature. Where the
 * Conflict_Detector decides what must be deferred, this module is the user-gated
 * workflow that finally *adopts* a version — and it is the ONLY place a deferred
 * version is ever applied to local data. It never runs during a
 * sync cycle; it is invoked from the UI when the user acts on a deferred item.
 *
 * Two concerns live here:
 *
 *   1. **Routing guard** ({@link itemNow}) — give a Unit's deferred item as it is
 *      now, with this device's side read from the projects held here, and whether
 *      it is a Review-and-Accept item or a Conflict, so a Review can only be
 *      opened with the accept/decline interface and a Conflict only with the
 *      local-vs-incoming chooser. Opening an item with the wrong interface is
 *      rejected. `acceptReview` / `declineReview` use this guard, so they
 *      refuse to act on a Conflict (or a Unit with no deferral).
 *
 *   2. **Review adoption** ({@link acceptReview}, {@link declineReview}) — the
 *      user-gated outcomes for a Review-and-Accept item:
 *        • accept  → apply the retained incoming snapshot to the affected Unit,
 *                    advance the affected Unit's baseline entry **per-unit** to the
 *                    resolved-against incoming version (siblings untouched), mark
 *                    the item APPLIED, and clear it.
 *        • decline → keep the local version untouched, record the declined
 *                    incoming version as dismissed so it is not re-offered, retain
 *                    the incoming Sync_Snapshot for recovery, then clear the item;
 *                    declining advances no baseline and pushes nothing.
 *      Conflict resolution ({@link resolveConflict}) — adopting a chosen version
 *      of a *diverged* Unit with append-only step safety and the delete-vs-change
 *      choice — advances the affected Unit's baseline entry **per-unit** to the
 *      resolved-against incoming version (removing the entry when that side is a
 *      deletion) and pushes nothing; the adopted state propagates on the next
 *      pull-first cycle, except a project deleted here, which stays on the
 *      server (sync-protocol SP-16, SP-13).
 *
 * The shared **fast-forward predicate** ({@link isAppendOnlySuperset}) is also
 * exported here for the orchestrator's Auto-Accept-Updates auto-apply path.
 *
 * ── State model & atomicity (consistent with sync-store.js / sync-baseline.js) ─
 * Like its sibling modules, this module is pure logic over the in-memory
 * {@link SyncState}: the helpers mutate `state` (advance the baseline via
 * `advanceBaseline`, clear the item via `clearItem`) and return a plain
 * {@link ResolutionResult}. Durable persistence is the caller's job — the panel
 * persists the mutated `state` through its `SyncStore` adapter (`saveSyncState`)
 * exactly as it does after detection — so resolution stays platform-independent
 * and parity-bearing.
 *
 * Every recoverable copy is built BEFORE any part of `state` is mutated, so if a
 * version cannot be retained (a clone throws) the operation aborts with the store
 * left entirely unchanged and the item still pending — "clear the item only on
 * success". The local projects array is never mutated in place: an
 * accept returns a NEW projects array with the affected project (and, within it,
 * the affected recording) replaced, so a caller's prior reference is never
 * corrupted and a decline leaves it byte-identical.
 *
 * ── Note on the signature ─────────────────────────────────────────────────────
 * A plain `acceptReview(state, store, unitRef)` signature would not suffice:
 * applying the incoming change to the affected recording AND advancing the
 * baseline to the *accepted project state* both require the local project, so —
 * following the synchronous, persistence-separate pattern already used by
 * `advanceBaseline` and the `upsert*` helpers (which take the in-memory `state`,
 * not the adapter) — these helpers take the local `projects` and return the
 * updated `projects` in
 * the result. The caller persists `state` separately. Making the application an
 * explicit, returned result (rather than relying on a caller to re-derive it)
 * keeps adoption the single, auditable place a version is applied.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): the adoption chokepoint appends step-history records and enforces the append-only superset rule, so it is bound by the format's step-history rules; the per-platform schemas are authoritative for field semantics.

import { advanceBaseline, getBaseline, getRecordingBaselineDigests } from './sync-baseline.js';
import { classifyUnit } from './conflict-detector.js';
import {
  clearItem,
  forgetKeptVersions,
  forgetProject,
  recordDismissedIncoming,
  isDismissedIncoming,
  PROJECT_UNIT_KEY,
} from './sync-store.js';
import {
  canonicalize,
  digestProject,
  digestProjectMetadata,
  digestRecording,
} from './sync-digest.js';
import { resolveActiveSteps } from './lib/session.js';

/**
 * Why a resolution did not apply, or `null` on success.
 *
 *   - `'not-found'`        the Unit has no active deferred item (NONE state).
 *   - `'wrong-interface'`  the item exists but is the other kind — e.g. opening a
 *                          Conflict with the Review interface.
 *   - `'no-resolution'`    a Conflict was opened with no explicit resolved state.
 *                          Resolution never defaults to keep-or-delete — the user
 *                          must choose — so an absent choice is rejected without
 *                          touching state.
 *   - `'not-appendable'`   the chosen resolved recording would drop or change step
 *                          records that exist in the conflicting histories, or
 *                          hold another content beside one, beyond the discard
 *                          the person confirmed. Adopting it would lose a
 *                          version, so the resolution aborts and the Conflict
 *                          is left unresolved.
 *   - `'needs-confirmation'` the keep discards step records: under an identity
 *                          both sides hold, the other side holds a content the
 *                          kept side lacks ({@link stepRecordsHeldDifferently},
 *                          SP-16); it is carried out only once the person has
 *                          confirmed discarding exactly those records by their
 *                          uuids (`discardOtherVersions`, with `keep`). The
 *                          result's `discards` names those uuids (SP-16).
 *   - `'stale'`            the decision was taken on the item as shown
 *                          (`shown`, {@link shownItemDigest}) and it has changed
 *                          since, by a sync or by an edit here; nothing changes
 *                          and the panel shows it again (SP-16).
 *   - `'apply-failed'`     a version could not be retained/applied (e.g. a missing
 *                          local project, a malformed resolved state, or an
 *                          unclonable copy); the store and projects are left
 *                          unchanged.
 *
 * @typedef {('not-found'|'wrong-interface'|'no-resolution'|'stale'|'not-appendable'|'needs-confirmation'|'apply-failed'|null)} ResolutionFailure
 */

/**
 * The outcome of a resolution action. On success `ok` is true, `projects` is the
 * resulting projects array (a new array for an accept; the input array unchanged
 * for a decline), and `item` is the item in its final form (status `APPLIED` for
 * an accepted Review). On failure `ok` is false, `reason` says why, `projects` is
 * the unchanged input array, and `state` is left untouched.
 *
 * @typedef {Object} ResolutionResult
 * @property {boolean} ok - true when the resolution applied
 * @property {('review'|'conflict'|null)} kind - the item's actual kind at call time
 * @property {ResolutionFailure} reason - why it failed, or null on success
 * @property {(import('./sync-types.js').ReviewItem|import('./sync-types.js').ConflictItem|null)} item
 *   the item in its final form (APPLIED for an accepted Review), the untouched
 *   item on a wrong-interface rejection, or null when none was found
 * @property {object[]} projects - the resulting local projects array
 * @property {(import('./sync-types.js').SnapshotRecord|import('./sync-types.js').UnitCopy|null)} [retained]
 *   on a decline, the retained recoverable incoming version (the project-level
 *   Sync_Snapshot when present, else the item's incoming copy)
 * @property {string[]} [discards]
 *   on a `needs-confirmation` rejection, the uuids of the step records whose
 *   other version keeping a side would discard
 * @property {boolean} [removed]
 *   true when a Conflict was resolved by accepting a deletion — the Unit was
 *   removed from `projects` and cleared from the adopted baseline
 */

/**
 * Deep, independent copy of an allowlisted, JSON-serializable projection
 * ({@link ProjectCopy}/{@link RecordingCopy}). A JSON round-trip is sufficient
 * and deterministic because the versions stored on a deferred item are always
 * allowlisted copies (never raw server JSON, never functions/cycles), so the
 * applied data can never be mutated through the caller's reference afterwards.
 * Matches the clone strategy in sync-store.js and sync-baseline.js. Throws if the
 * value is not JSON-serializable, which the callers use as the abort signal
 * BEFORE any state mutation.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Report the kind of the deferred item a cycle stored for a Unit.
 * Conflicts are checked before reviews; the two maps are mutually
 * exclusive per `unitRef` (guaranteed by sync-store.js), so a Unit resolves to at
 * most one kind. Returns `null` for a Unit in the NONE state (no active item),
 * which lets a caller open neither interface.
 *
 * What the item is now, which the resolution interfaces go by, is
 * {@link itemNow}'s to say: a stored Review whose Unit has changed here since is
 * a Conflict.
 *
 * @param {import('./sync-types.js').SyncState | null | undefined} state - the loaded SyncState
 * @param {import('./sync-types.js').UnitRef} unitRef - the Unit's idempotency key
 * @returns {('review'|'conflict'|null)}
 */
export function itemKind(state, unitRef) {
  if (!state) return null;
  if (state.conflicts && state.conflicts[unitRef]) return 'conflict';
  if (state.reviews && state.reviews[unitRef]) return 'review';
  return null;
}

/**
 * Whether the unit of a review has moved from its baseline here, so that it
 * meets the conflict rule (sync-protocol SP-11), by the detector's own table.
 * A project deleted here, with a review of a change to its name and metadata,
 * has not: that review still offers the incoming copy (SP-10).
 *
 * @param {import('./sync-types.js').SyncState} state
 * @param {import('./sync-types.js').ReviewItem} item
 * @param {object|null} here - the unit as it is here, or null when it is gone
 * @returns {boolean}
 */
function reviewIsConflict(state, item, here) {
  const baseline = getBaseline(state, item.project_id);
  let digestOf;
  let agreed;
  if (item.recording_id != null) {
    digestOf = digestRecording;
    agreed = getRecordingBaselineDigests(baseline).get(item.recording_id) ?? null;
  } else if (item.incoming == null) {
    digestOf = digestProject;
    agreed = baseline?.digest ?? null;
  } else {
    if (here == null) return false;
    digestOf = digestProjectMetadata;
    agreed = baseline == null ? null : digestProjectMetadata(baseline.agreedState);
  }
  const digest = (unit) => (unit == null ? null : digestOf(unit));
  const kind = classifyUnit(digest(here), digest(item.incoming), agreed);
  return kind === 'diverged' || kind === 'conflict-delete-vs-change';
}

/**
 * The review or conflict of a unit as it is now: what every view shows and
 * every decision is taken on. The side of this device is read from the
 * projects held here, never from the version a cycle recorded, and a review
 * whose unit has changed here since so that it meets SP-11 is a conflict
 * (sync-protocol SP-16). A review says whether its unit is `held` here, which decides whether
 * accepting it changes a project's own fields or adds the project whole
 * (SP-10). The item is a copy, so a later edit here never changes one shown.
 * Nothing is stored: the next cycle records what it finds.
 *
 * @param {import('./sync-types.js').SyncState | null | undefined} state
 * @param {import('./sync-types.js').UnitRef} unitRef
 * @param {object[]|null} projects - the projects held here, or null when they
 *   could not be read: the item is then given as the cycle recorded it. A review
 *   given so says nothing of `held`, so a decision on it is stale and the panel
 *   shows it again
 * @returns {{ kind: 'review'|'conflict'|null, item: import('./sync-types.js').ReviewItem | import('./sync-types.js').ConflictItem | null }}
 */
export function itemNow(state, unitRef, projects) {
  const kind = itemKind(state, unitRef);
  if (kind === null) return { kind, item: null };
  const item = kind === 'conflict' ? state.conflicts[unitRef] : state.reviews[unitRef];
  if (!Array.isArray(projects)) return { kind, item };
  const project = projects.find((p) => p?.project_id === item.project_id) ?? null;
  const here =
    item.recording_id == null
      ? project
      : (project?.recordings?.find((r) => r?.recording_id === item.recording_id) ?? null);
  if (kind === 'review' && !reviewIsConflict(state, item, here)) {
    return { kind, item: { ...item, held: here != null } };
  }
  const { project_id, recording_id, incoming, detectedAt } = item;
  return {
    kind: 'conflict',
    item: {
      kind: 'conflict',
      unitRef,
      project_id,
      recording_id,
      local: here == null ? null : deepCopy(here),
      incoming,
      detectedAt,
    },
  };
}

/**
 * Return a copy of `project` with the recording matching `recordingCopy`'s id
 * replaced by `recordingCopy`; if no such recording exists locally the recording
 * is appended as a new sibling. The project object and its `recordings` array are
 * rebuilt (never mutated in place) so a caller's prior reference stays intact.
 *
 * @param {object} project - the local project to apply into
 * @param {import('./sync-types.js').RecordingCopy} recordingCopy - the incoming recording
 * @returns {object} a new project object with the recording applied
 */
function applyRecordingToProject(project, recordingCopy) {
  const recordings = Array.isArray(project.recordings) ? project.recordings : [];
  const index = recordings.findIndex(
    (recording) => recording && recording.recording_id === recordingCopy.recording_id,
  );
  const nextRecordings =
    index >= 0
      ? recordings.map((recording, i) => (i === index ? recordingCopy : recording))
      : [...recordings, recordingCopy];
  return { ...project, recordings: nextRecordings };
}

/**
 * Allowlisted projection of a project's own scalar identity fields (no
 * recordings) — the base for assembling a per-project baseline's agreed state.
 * The one copy: sync-client.js imports it, so a baseline written from the
 * resolution path is shaped exactly like one written from the sync cycle.
 *
 * @param {object} project
 * @returns {{project_id: string, name?: string, created_at?: string, metadata?: object}}
 */
export function projectMetaSkeleton(project) {
  return {
    project_id: project.project_id,
    name: project.name,
    created_at: project.created_at,
    ...(project.metadata && { metadata: project.metadata }),
  };
}

/**
 * Advance ONLY one recording's entry within the per-project Sync_Baseline to the
 * **resolved-against incoming** recording, leaving every sibling recording's
 * baseline entry unchanged. This is the per-unit baseline rule shared by
 * `acceptReview` and `resolveConflict`: resolving one recording must never mark a
 * locally-changed sibling as agreed (the latent bug this revision fixes).
 *
 *   - `incomingRecordingCopy` present → the recording's baseline entry is set to
 *     that resolved-against incoming version (replacing the prior agreed entry,
 *     or inserting one when the project's baseline had none for it).
 *   - `incomingRecordingCopy` is `null` → the resolved-against incoming side is a
 *     deletion, so the recording's baseline entry is REMOVED, so the
 *     surviving/kept local version reads as a one-sided change (changed-local-
 *     outgoing, or local-new when no project baseline remains) and is pushed on
 *     the next cycle. A removal when no baseline exists at all is a no-op.
 *
 * The agreed project's own fields are taken from the current agreed project when
 * a baseline exists, so it is literally the current agreed project with one
 * recording replaced; with no baseline the agreed project carries only its
 * `project_id`, so recording agreement on one recording records none on the
 * project's own name and metadata (sync-protocol SP-10).
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {string} recording_id
 * @param {import('./sync-types.js').RecordingCopy | null} incomingRecordingCopy
 * @param {() => number} now - clock source for the baseline stamp
 * @returns {void}
 */
function advanceRecordingBaselineEntry(
  state,
  project_id,
  recording_id,
  incomingRecordingCopy,
  now,
) {
  const existing = state.baselines ? state.baselines[project_id] : undefined;
  // Nothing to remove when the resolved-against side is a deletion and there is
  // no agreed state at all.
  if (incomingRecordingCopy == null && !existing) return;

  const baseRecordings = existing?.agreedState?.recordings
    ? [...existing.agreedState.recordings]
    : [];
  const idx = baseRecordings.findIndex((r) => r && r.recording_id === recording_id);

  if (incomingRecordingCopy == null) {
    // Resolved-against incoming side is a deletion → remove the entry.
    if (idx >= 0) baseRecordings.splice(idx, 1);
  } else if (idx >= 0) {
    baseRecordings[idx] = incomingRecordingCopy;
  } else {
    baseRecordings.push(incomingRecordingCopy);
  }

  // The agreed project's own fields come from the current agreed project when a
  // baseline exists; with none, only the project_id is carried, so this records
  // no agreement on the project's own name and metadata (sync-protocol SP-10).
  const meta = existing ? projectMetaSkeleton(existing.agreedState) : { project_id };
  advanceBaseline(state, project_id, { ...meta, recordings: baseRecordings }, now);
}

/**
 * Advance a whole-project Sync_Baseline to the **resolved-against incoming**
 * project, or clear it when the resolved-against incoming side is a deletion.
 * Used for project-level Units, where the resolved-against version
 * is the entire incoming project (or its absence).
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {import('./sync-types.js').ProjectCopy | null} incomingProjectCopy
 * @param {() => number} now - clock source for the baseline stamp
 * @returns {void}
 */
function advanceProjectBaselineEntry(state, project_id, incomingProjectCopy, now) {
  if (incomingProjectCopy == null) {
    if (state.baselines) delete state.baselines[project_id];
    return;
  }
  advanceBaseline(state, project_id, incomingProjectCopy, now);
}

/**
 * Advance the agreement on the project's own name and metadata alone to the
 * incoming project's fields, every recording's entry unchanged (sync-protocol
 * SP-10): the baseline step of accepting a review of those fields.
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {string} project_id
 * @param {import('./sync-types.js').ProjectCopy} incomingProjectCopy
 * @param {() => number} now
 * @returns {void}
 */
function advanceProjectFieldsBaselineEntry(state, project_id, incomingProjectCopy, now) {
  const recordings = state.baselines?.[project_id]?.agreedState?.recordings ?? [];
  advanceBaseline(
    state,
    project_id,
    { ...projectMetaSkeleton(incomingProjectCopy), recordings },
    now,
  );
}

/**
 * Report whether `candidate` is an **append-only superset** of `base` — i.e. it
 * holds every committed step record present in `base` unchanged and no other
 * record under its `uuid` (sync-protocol SP-12). This is the
 * **fast-forward** predicate the orchestrator's Auto-Accept-Updates path uses to
 * decide whether a `changed-incoming` recording may be auto-applied: an incoming
 * version is auto-applied only when it is a true fast-forward of the Sync_Baseline
 * (it adds records and drops or changes none); any other incoming version
 * (a record dropped or changed) is still held for explicit Review.
 *
 * Exported for reuse by the orchestrator. It is total over both granularities
 * (recording- and project-level {@link UnitCopy}) via {@link collectStepRecords},
 * and treats a `null`/absent `base` as having no records (so anything is a
 * superset of nothing). A record is compared in its canonical form, the one the
 * unit digests read, so key order never matters.
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} base - the baseline version
 * @param {import('./sync-types.js').UnitCopy | null | undefined} candidate - the incoming version
 * @returns {boolean} true iff `candidate` holds every step record of `base`
 *   unchanged and no other record under its uuid
 */
export function isAppendOnlySuperset(base, candidate) {
  const held = collectStepRecords(candidate);
  for (const [uuid, contents] of collectStepRecords(base)) {
    // A record is held only when every record the candidate holds under its
    // uuid is that record, content included.
    const there = held.get(uuid);
    if (!there || there.size !== contents.size) return false;
    for (const content of there) if (!contents.has(content)) return false;
  }
  return true;
}

/**
 * Canonical digest of a {@link UnitCopy}'s **non-step content** — everything that
 * is not the step history (`recording_id`/`project_id`, `name`, `created_at`,
 * `metadata`). Used by {@link isContentFastForward} to decide whether an incoming
 * version changed anything *besides* its steps.
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} copy
 * @returns {string}
 */
function nonStepContent(copy) {
  // Drop the step history (recording-level `steps`, project-level `recordings`)
  // and canonicalize the rest so key order / metadata shape never matters.
  const { steps: _steps, recordings: _recordings, ...rest } = copy ?? {};
  return canonicalize(rest);
}

/**
 * Report whether `candidate` is a **content fast-forward** of `base`: its step
 * history is an append-only superset ({@link isAppendOnlySuperset}) AND it changes
 * **nothing else** — same name, same metadata (same non-step content).
 *
 * This is the predicate the orchestrator's Auto-Accept-Updates gate consults. The
 * append-only check alone is too permissive: a server-side **rename or metadata
 * edit** leaves the step history identical (a trivial superset), so it would slip
 * through as a "fast-forward" and be silently auto-applied. But the documented
 * contract (sync-protocol SP-12) is that auto-apply happens only when the
 * incoming version holds every baseline step record unchanged and no other
 * record under its identity, adds new ones and changes nothing else — a pure
 * rename adds nothing to history. A step append is lossless to adopt silently;
 * silently renaming a recording the user has open is a surprising, separate change, so it must go to
 * Review even with the toggle on. This predicate enforces exactly that.
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} base - the baseline version
 * @param {import('./sync-types.js').UnitCopy | null | undefined} candidate - the incoming version
 * @returns {boolean} true iff `candidate` is `base` plus appended steps and nothing else
 */
export function isContentFastForward(base, candidate) {
  if (!isAppendOnlySuperset(base, candidate)) return false;
  // No baseline → the "superset of nothing" edge (never reached by the gate,
  // which only runs this when local == baseline); there is no non-step content
  // to compare against, so defer to the step-superset result.
  if (base == null) return true;
  return nonStepContent(base) === nonStepContent(candidate);
}

/**
 * Clear the user's decided item and drop the versions this client keeps that
 * the decision settles, every unit's for a decision on the project's own unit:
 * a version sent before the decision that the server holds again is another
 * device's change (sync-protocol SP-10).
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {import('./sync-types.js').UnitRef} unitRef
 * @param {{project_id: string, recording_id: string|null}} item - the decided item
 * @returns {void}
 */
function clearDecidedItem(state, unitRef, item) {
  clearItem(state, unitRef);
  forgetKeptVersions(state, item.project_id, item.recording_id);
}

/**
 * Whether a review decides the project's own name and metadata alone: a
 * project-level review that carries an incoming version. A review of a
 * project the server deleted carries none and is decided whole.
 *
 * @param {import('./sync-types.js').ReviewItem} item
 * @returns {boolean}
 */
function decidesProjectFieldsAlone(item) {
  return item.recording_id == null && item.incoming != null;
}

/**
 * Clear a decided review of the project's own name and metadata and drop the
 * versions this client keeps of those fields alone; every recording keeps its
 * own (sync-protocol SP-10).
 *
 * @param {import('./sync-types.js').SyncState} state - mutated in place
 * @param {import('./sync-types.js').UnitRef} unitRef
 * @param {{project_id: string}} item - the decided review
 * @returns {void}
 */
function clearDecidedProjectFieldsReview(state, unitRef, item) {
  clearItem(state, unitRef);
  forgetKeptVersions(state, item.project_id, PROJECT_UNIT_KEY);
}

/**
 * The local project with the incoming project's own name and metadata adopted,
 * its recordings and everything else kept (sync-protocol SP-10).
 *
 * @param {object} localProject
 * @param {import('./sync-types.js').ProjectCopy} incomingProject
 * @returns {object}
 */
function withProjectFields(localProject, incomingProject) {
  const { metadata: _metadata, ...rest } = localProject;
  return { ...rest, ...projectMetaSkeleton(incomingProject) };
}

/**
 * Accept a PENDING Review-and-Accept item: adopt the retained incoming change.
 *
 * Steps, in an order that keeps the store untouched
 * on any failure:
 *   1. Routing guard — act only on a Review item; reject a Conflict or a
 *      NONE-state Unit.
 *   2. Build the adopted local state from recoverable copies, with no state
 *      mutation:
 *        • recording-level item → apply the incoming {@link RecordingCopy} into
 *          its project (replacing the unchanged-since-baseline local recording),
 *          or, when the incoming side is a deletion (`deleted-remote-review`,
 *          `incoming == null`), REMOVE the recording from its project;
 *        • project-level item → the incoming project's own name and metadata
 *          are adopted into the local project, every recording kept as it is
 *          (a review of those fields decides them alone); with no local
 *          project the incoming copy is added whole; when the incoming side
 *          is a whole-project deletion, the project leaves the list and every
 *          unit of it is settled (no review, conflict, dismissal or kept
 *          version of its recordings stays).
 *      A missing local project (recording-level) or an unclonable copy aborts
 *      with `reason: 'apply-failed'`, store unchanged.
 *   3. Advance the baseline **per-unit** to the **resolved-against incoming
 *      version** — NOT to the adopted local state: a recording-level
 *      accept updates ONLY that recording's entry in the per-project baseline
 *      (leaving siblings untouched), removing the entry when the incoming side is
 *      a deletion; a project-level accept advances the agreement on the
 *      project's own name and metadata alone, every recording's entry
 *      unchanged, advances the whole project baseline to a copy added whole,
 *      or clears it for a deletion. For an accept the resolved-against
 *      version equals the adopted state, so the Unit reads as `already-converged` on a subsequent
 *      identical pull and nothing is pushed. Accepting pushes nothing.
 *   4. Mark the item APPLIED and clear it from the store.
 *
 * The affected recording in the returned `projects` equals the incoming version;
 * sibling recordings and every other Unit's local data and baseline entry
 * are untouched. Persistence of the mutated `state` is the caller's
 * responsibility (see module header).
 *
 * @param {import('./sync-types.js').SyncState} state - the loaded SyncState; its
 *   `baselines` and `reviews` maps are mutated in place on success
 * @param {object[]} projects - the local projects array (never mutated in place)
 * @param {import('./sync-types.js').UnitRef} unitRef - the Unit to accept
 * @param {{ now?: () => number, shown?: string }} [options] - `now`, the clock
 *   source for the baseline stamp (injectable for tests; defaults to
 *   `Date.now`); `shown`, the review as the person saw it
 *   ({@link shownItemDigest}): when given, a decision on one that has changed
 *   since is rejected as `stale`
 * @returns {ResolutionResult}
 */
export function acceptReview(state, projects, unitRef, options = {}) {
  const now = options.now ?? Date.now;
  const currentProjects = Array.isArray(projects) ? projects : [];

  // 1. Routing guard: act only on a Review item.
  const { kind, item } = itemNow(state, unitRef, currentProjects);
  if (kind !== 'review') {
    return {
      ok: false,
      kind,
      reason: kind === null ? 'not-found' : 'wrong-interface',
      item,
      projects: currentProjects,
    };
  }
  // Carried out only on the version the person was shown (sync-protocol SP-16).
  if (options.shown !== undefined && options.shown !== shownItemDigest(item)) {
    return { ok: false, kind, reason: 'stale', item, projects: currentProjects };
  }

  const isRecordingLevel = item.recording_id != null;
  // A `deleted-remote-review` item carries no incoming version: the resolved-
  // against incoming side is a deletion. Accepting it adopts the deletion.
  const isDeletion = item.incoming == null;

  // 2. Build the adopted local state from recoverable copies BEFORE mutating
  //    state, so any failure here aborts with the store unchanged. Also
  //    capture the resolved-against incoming version (a deep copy, or null for a
  //    deletion) used to advance the baseline per-unit in step 3.
  let incomingCopy = null;
  let adoptedProject;
  let nextProjects;
  // Whether this accept decides the project's own name and metadata alone:
  // a review of a change to them, with a local project to adopt them into.
  let fieldsAlone = false;
  try {
    if (!isDeletion) incomingCopy = deepCopy(item.incoming);

    if (isRecordingLevel) {
      const index = currentProjects.findIndex(
        (project) => project && project.project_id === item.project_id,
      );
      if (index < 0) {
        // No local project to apply the recording change into — cannot adopt
        // without risking an inconsistent state, so abort unchanged.
        return {
          ok: false,
          kind: 'review',
          reason: 'apply-failed',
          item,
          projects: currentProjects,
        };
      }
      adoptedProject = isDeletion
        ? removeRecordingFromProject(currentProjects[index], item.recording_id)
        : applyRecordingToProject(currentProjects[index], incomingCopy);
      nextProjects = currentProjects.map((project, i) => (i === index ? adoptedProject : project));
    } else {
      // Project-level review.
      const index = currentProjects.findIndex(
        (project) => project && project.project_id === item.project_id,
      );
      fieldsAlone = decidesProjectFieldsAlone(item) && index >= 0;
      if (isDeletion) {
        // Adopt the whole-project deletion: the project leaves the list, as a
        // deleted conflict side does (resolveConflict). A no-op when the
        // project is already absent locally.
        nextProjects = index >= 0 ? currentProjects.filter((_, i) => i !== index) : currentProjects;
      } else if (fieldsAlone) {
        // A review of the project's own name and metadata adopts those fields
        // alone: every recording keeps its local version.
        nextProjects = currentProjects.map((project, i) =>
          i === index ? withProjectFields(project, incomingCopy) : project,
        );
      } else {
        // No local project to adopt the fields into: the incoming copy is
        // added whole, and agreed whole in step 3.
        nextProjects = [...currentProjects, incomingCopy];
      }
    }
  } catch {
    // A version that cannot be retained as a recoverable copy aborts the accept
    // with the store and projects left unchanged.
    return { ok: false, kind: 'review', reason: 'apply-failed', item, projects: currentProjects };
  }

  // 3. Advance the baseline PER-UNIT to the resolved-against incoming version,
  // not to the adopted state. A recording-level accept touches
  //    only that recording's baseline entry (siblings untouched), removing it for
  //    a deletion; a project-level accept advances the agreement on the
  //    project's own fields alone, the whole project baseline for a copy
  //    added whole, or clears it for a deletion. Accepting never pushes.
  if (isRecordingLevel) {
    advanceRecordingBaselineEntry(state, item.project_id, item.recording_id, incomingCopy, now);
  } else if (fieldsAlone) {
    advanceProjectFieldsBaselineEntry(state, item.project_id, incomingCopy, now);
  } else {
    advanceProjectBaselineEntry(state, item.project_id, incomingCopy, now);
  }

  // 4. Transition the item to APPLIED, then clear it. The cleared
  //    item is returned in its APPLIED form so the caller can observe the
  //    transition even though it no longer needs attention.
  const appliedItem = { ...item, status: 'APPLIED' };
  if (fieldsAlone) clearDecidedProjectFieldsReview(state, unitRef, item);
  else clearDecidedItem(state, unitRef, item);
  if (!isRecordingLevel && isDeletion) forgetProject(state, item.project_id);

  return { ok: true, kind: 'review', reason: null, item: appliedItem, projects: nextProjects };
}

/**
 * Canonical digest of a Review item's retained incoming version, at the item's
 * own granularity, used to record a decline as a dismissal. A
 * recording-level item digests its {@link RecordingCopy} with
 * {@link digestRecording} (which matches the `digestIncoming` the
 * Conflict_Detector computes for that recording, so the orchestrator re-offers
 * the SAME incoming version as dismissed and a DIFFERENT one afresh); a
 * project-level item digests its {@link ProjectCopy}'s own name and metadata
 * with {@link digestProjectMetadata}.
 *
 * A `deleted-remote-review` item carries no incoming version (`incoming == null`)
 * — the resolved-against incoming side is a deletion — so its dismissal is keyed
 * by the stable {@link DISMISSED_DELETION_DIGEST} sentinel, letting a declined
 * server deletion stay suppressed while a later, non-deletion incoming version is
 * classified afresh.
 *
 * @param {import('./sync-types.js').ReviewItem} item
 * @returns {string} the canonical dismissal digest for the item's incoming version
 */
function dismissedIncomingDigest(item) {
  return incomingDismissalDigest(item.incoming, item.recording_id);
}

/**
 * Stable sentinel digest recorded when a server-side deletion Review
 * (`deleted-remote-review`, whose incoming version is absent) is declined. It is
 * deliberately not a value any real Unit projection can produce, so it can never
 * collide with a content digest. Exported so the orchestrator's reconcile
 * phase can recognize a dismissed server deletion with the same sentinel the
 * decline path records.
 *
 * @type {string}
 */
export const DISMISSED_DELETION_DIGEST = '\u0000deleted-incoming';

/**
 * Canonical dismissal digest for a retained incoming version at its own
 * granularity — the single source of truth shared by the decline path
 * ({@link declineReview}) and the orchestrator's reconcile phase, so a version
 * dismissed by a decline is recognized as the SAME version when a later cycle
 * re-pulls it.
 *
 *   - a recording-level incoming version → {@link digestRecording} (matches the
 *     `digestIncoming` the Conflict_Detector computes for that recording);
 *   - a project-level incoming version → {@link digestProjectMetadata}: a
 *     review of the project's own name and metadata is about those fields, so
 *     a later change to a recording alone does not re-offer it;
 *   - an absent incoming version (a `deleted-remote-review`) → the stable
 *     {@link DISMISSED_DELETION_DIGEST} sentinel.
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} incoming - the retained incoming version, or null for a deletion
 * @param {string|null} recording_id - the Unit's recording id, or null for a project-level Unit
 * @returns {string} the canonical dismissal digest
 */
export function incomingDismissalDigest(incoming, recording_id) {
  if (incoming == null) return DISMISSED_DELETION_DIGEST;
  return recording_id == null ? digestProjectMetadata(incoming) : digestRecording(incoming);
}

/**
 * Whether the user declined this incoming version of a unit (sync-protocol
 * SP-18): its dismissal digest is the one recorded for the unit. A dismissal of
 * a project's own unit recorded before it covered the name and metadata alone
 * holds the whole project's digest, and still matches that same version.
 *
 * @param {import('./sync-types.js').SyncState} state
 * @param {import('./sync-types.js').UnitRef} unitRef
 * @param {object|null} incoming - the unit's incoming version, or null for a deletion
 * @param {string|null} recording_id - null for the project's own unit
 * @returns {boolean}
 */
export function isDeclinedIncoming(state, unitRef, incoming, recording_id) {
  if (isDismissedIncoming(state, unitRef, incomingDismissalDigest(incoming, recording_id))) {
    return true;
  }
  return (
    recording_id == null &&
    incoming != null &&
    isDismissedIncoming(state, unitRef, digestProject(incoming))
  );
}

/**
 * Decline a Review-and-Accept item: keep the local version, record the declined
 * incoming version as dismissed, and retain the incoming Sync_Snapshot for later
 * recovery. Declining advances NO baseline and
 * pushes NOTHING — it is a dismissal, never a way to overwrite the server change
 * with the local version.
 *
 * The local `projects` are returned unchanged (the incoming change is never
 * applied) and the project-level retained `Sync_Snapshot` is left in place, so
 * the declined incoming change stays recoverable. Before the Review item is
 * cleared, the canonical digest of the declined incoming version is
 * recorded in `dismissedIncoming` so a later cycle that pulls the SAME
 * incoming version does not re-offer it as a fresh Review item; a later cycle
 * that pulls a DIFFERENT incoming version finds no digest match and classifies it
 * afresh. `snapshots` is intentionally not touched. The retained
 * recoverable version is surfaced on the result for the caller's recovery
 * affordances — the project-level snapshot when one was retained on pull,
 * otherwise the item's own incoming copy.
 *
 * @param {import('./sync-types.js').SyncState} state - the loaded SyncState; its
 *   `reviews` and `dismissedIncoming` maps are mutated in place on success
 *   (snapshots are preserved)
 * @param {object[]} projects - the local projects array (returned unchanged)
 * @param {import('./sync-types.js').UnitRef} unitRef - the Unit to decline
 * @param {{ shown?: string }} [options] - as for {@link acceptReview}
 * @returns {ResolutionResult}
 */
export function declineReview(state, projects, unitRef, options = {}) {
  const currentProjects = Array.isArray(projects) ? projects : [];

  // Routing guard: act only on a Review item.
  const { kind, item } = itemNow(state, unitRef, currentProjects);
  if (kind !== 'review') {
    return {
      ok: false,
      kind,
      reason: kind === null ? 'not-found' : 'wrong-interface',
      item,
      projects: currentProjects,
    };
  }
  // Carried out only on the version the person was shown (sync-protocol SP-16).
  if (options.shown !== undefined && options.shown !== shownItemDigest(item)) {
    return { ok: false, kind, reason: 'stale', item, projects: currentProjects };
  }

  // The declined incoming change must stay recoverable. The retained
  // project-level Sync_Snapshot is the durable recovery point; fall back to the
  // item's own incoming copy when no project snapshot was retained. Neither is
  // removed here — only the Review item is cleared.
  const retained = (state.snapshots && state.snapshots[item.project_id]) ?? item.incoming ?? null;

  // Compute the dismissal digest from the item BEFORE clearing it (the item is
  // captured above, so the digest survives the clear).
  const declinedDigest = dismissedIncomingDigest(item);

  // Keep the local version unchanged; do NOT push and do NOT advance the baseline.
  // Clear the Review item FIRST: `clearItem` returns the Unit fully
  // to NONE, which also wipes any prior dismissed-incoming marker for it.
  if (decidesProjectFieldsAlone(item)) clearDecidedProjectFieldsReview(state, unitRef, item);
  else clearDecidedItem(state, unitRef, item);

  // Record the declined incoming version as dismissed AFTER the clear, so the
  // dismissal survives and the same incoming version is not re-offered next cycle.
  // Recording before the clear would be immediately wiped by
  // `clearItem`'s dismissal-clearing clause.
  recordDismissedIncoming(state, unitRef, declinedDigest);

  return { ok: true, kind: 'review', reason: null, item, projects: currentProjects, retained };
}

// ─── Conflict resolution (resolveConflict) ────────────────────────────────────

/**
 * Deletion sentinel for {@link resolveConflict}. Passing a `resolvedState` whose
 * `deleted` flag is `true` selects the "accept the deletion" outcome of a
 * delete-vs-change Conflict: the Unit is removed from `projects` and cleared from
 * the adopted baseline.
 *
 * Detection is by the `deleted === true` flag, NOT by object identity, so a
 * caller may pass this frozen constant or any `{ deleted: true }`-shaped value
 * (e.g. one rebuilt after a structured-clone across a message boundary). A
 * recording/project copy never carries a top-level `deleted` flag (only its
 * individual step records do), so the sentinel can never be mistaken for a
 * chosen resolved state.
 *
 * Resolution NEVER defaults to a deletion: an absent `resolvedState` is rejected
 * as `no-resolution`, so the keep-vs-delete choice for a delete-vs-change
 * Conflict is always explicit and defaults to neither.
 *
 * @type {{ deleted: true }}
 */
export const DELETE_RESOLUTION = Object.freeze({ deleted: true });

/**
 * The item as shown: the canonical form of a Conflict's both sides, or of a
 * Review's incoming one and whether its unit is held here, and its unit. A panel takes it when it shows the item
 * ({@link itemNow}), and a decision taken there is carried out only on an item
 * that still has it (sync-protocol SP-16): a sync, or an edit here, that
 * changed what was shown while the person decided makes the decision stale.
 *
 * @param {import('./sync-types.js').ConflictItem | import('./sync-types.js').ReviewItem} item
 * @returns {string}
 */
export function shownItemDigest(item) {
  return canonicalize({
    unitRef: item?.unitRef ?? null,
    local: item?.local ?? null,
    incoming: item?.incoming ?? null,
    held: item?.held ?? null,
  });
}

/**
 * Every step record of a {@link UnitCopy}, across both granularities, with the
 * recording that holds it: a recording copy's own `steps` (the copy itself is
 * the recording), and every recording's `steps` inside a project copy. Records
 * with no `uuid` are left out.
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} unitCopy
 * @returns {{ recording: object, inProject: boolean, step: object }[]}
 */
function stepRecordEntries(unitCopy) {
  if (!unitCopy || typeof unitCopy !== 'object') return [];
  const recordings = [];
  if (Array.isArray(unitCopy.steps)) recordings.push([unitCopy, false]);
  if (Array.isArray(unitCopy.recordings)) {
    for (const recording of unitCopy.recordings) {
      if (recording && Array.isArray(recording.steps)) recordings.push([recording, true]);
    }
  }
  return recordings.flatMap(([recording, inProject]) =>
    recording.steps
      .filter((step) => step && step.uuid != null)
      .map((step) => ({ recording, inProject, step })),
  );
}

/** Every step record of a {@link UnitCopy} ({@link stepRecordEntries}). */
function stepRecordsOf(unitCopy) {
  return stepRecordEntries(unitCopy).map((entry) => entry.step);
}

/**
 * The step records of a {@link UnitCopy} ({@link stepRecordsOf}) as a map from
 * each `uuid` to the canonical forms of the records that carry it: a copy holds
 * a record when it holds its uuid with its canonical form, its identity and its
 * content (sync-protocol SP-12).
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} unitCopy
 * @returns {Map<string, Set<string>>}
 */
function collectStepRecords(unitCopy) {
  const records = new Map();
  for (const step of stepRecordsOf(unitCopy)) {
    if (!records.has(step.uuid)) records.set(step.uuid, new Set());
    records.get(step.uuid).add(canonicalize(step));
  }
  return records;
}

/**
 * The step records of a {@link UnitCopy} per identity within its recording: the
 * key is the recording (none for a recording copy) and the `uuid`, and each
 * entry holds the records under it and their canonical forms, with its
 * recording (sync-protocol SP-16).
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} unitCopy
 * @returns {Map<string, { uuid: string, contents: Set<string>, steps: object[], recording: object, inProject: boolean }>}
 */
function stepRecordsByIdentity(unitCopy) {
  const records = new Map();
  for (const { recording, inProject, step } of stepRecordEntries(unitCopy)) {
    const key = `${inProject ? (recording.recording_id ?? '') : ''}\n${step.uuid}`;
    if (!records.has(key)) {
      records.set(key, { uuid: step.uuid, contents: new Set(), steps: [], recording, inProject });
    }
    records.get(key).contents.add(canonicalize(step));
    records.get(key).steps.push(step);
  }
  return records;
}

/**
 * The identities of a Conflict's two sides ({@link stepRecordsByIdentity}),
 * each with the side records under it.
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} local
 * @param {import('./sync-types.js').UnitCopy | null | undefined} incoming
 */
function sidesByIdentity(local, incoming) {
  const sides = { local: stepRecordsByIdentity(local), incoming: stepRecordsByIdentity(incoming) };
  const keys = [...new Set([...sides.local.keys(), ...sides.incoming.keys()])];
  return { sides, keys };
}

/**
 * The identities whose other version keeping `keep` discards: both sides hold
 * the identity, and the other side holds a content under it that the kept side
 * does not. Without `keep`, the identities either keep would discard from:
 * those the two sides hold with different contents. A copy that holds one
 * identity twice discards nothing where the other side holds it alike.
 *
 * @param {ReturnType<typeof sidesByIdentity>} identities
 * @param {'local'|'incoming'|null} keep
 * @returns {string[]} identity keys, in this device's order
 */
function discardedIdentities({ sides, keys }, keep) {
  const discards = (kept, other) => (key) =>
    kept.has(key) &&
    other.has(key) &&
    [...other.get(key).contents].some((content) => !kept.get(key).contents.has(content));
  const byLocal = discards(sides.local, sides.incoming);
  const byIncoming = discards(sides.incoming, sides.local);
  if (keep === 'local') return keys.filter(byLocal);
  if (keep === 'incoming') return keys.filter(byIncoming);
  return keys.filter((key) => byLocal(key) || byIncoming(key));
}

/**
 * The step records a keep discards: under an identity both sides hold, each
 * record of the other side whose content the kept side lacks there. Without
 * `keep`, the records either keep can discard, this device's first. No Docent
 * client changes a record in place, so these come only from a copy changed
 * elsewhere; one identity holds one content, so the discard is the person's
 * to confirm (sync-protocol SP-16).
 *
 * @param {import('./sync-types.js').UnitCopy | null | undefined} local
 * @param {import('./sync-types.js').UnitCopy | null | undefined} incoming
 * @param {'local'|'incoming'|null} [keep] - the side kept, when chosen
 * @returns {{ uuid: string, record: object, holder: 'local'|'incoming', recording: object, inProject: boolean }[]}
 *   one entry per discarded record, with the side and the recording that hold it
 */
export function stepRecordsHeldDifferently(local, incoming, keep = null) {
  const identities = sidesByIdentity(local, incoming);
  const { sides } = identities;
  const discarded = (holder) => (key) => {
    const kept = sides[holder === 'local' ? 'incoming' : 'local'].get(key);
    const held = sides[holder].get(key);
    return held.steps
      .filter((record) => !kept.contents.has(canonicalize(record)))
      .map((record) => ({
        uuid: held.uuid,
        record,
        holder,
        recording: held.recording,
        inProject: held.inProject,
      }));
  };
  const keys = discardedIdentities(identities, keep);
  if (keep === 'local') return keys.flatMap(discarded('incoming'));
  if (keep === 'incoming') return keys.flatMap(discarded('local'));
  return [...keys.flatMap(discarded('local')), ...keys.flatMap(discarded('incoming'))];
}

/**
 * The step records of two histories for a keep: every record of the chosen
 * side, then every record of the other side under an identity the chosen side
 * does not hold. An identity the chosen side holds keeps the chosen side's
 * records, its version (the discard the person confirms, SP-16); a record held
 * twice with one content is held once.
 *
 * @param {object[]} chosenSteps - the chosen side's records (placed first)
 * @param {object[]} otherSteps - the other side's records
 * @returns {object[]}
 */
export function unionStepRecords(chosenSteps, otherSteps) {
  const chosen = (chosenSteps ?? []).filter((step) => step && step.uuid != null);
  const chosenUuids = new Set(chosen.map((step) => step.uuid));
  const other = (otherSteps ?? []).filter(
    (step) => step && step.uuid != null && !chosenUuids.has(step.uuid),
  );
  const seen = new Set();
  return [...chosen, ...other].filter((step) => {
    const record = `${step.uuid}\n${canonicalize(step)}`;
    if (seen.has(record)) return false;
    seen.add(record);
    return true;
  });
}

/**
 * Derive the Active View of every recording in a resolved {@link UnitCopy} via
 * {@link resolveActiveSteps}, the same function the rest of Docent uses.
 * Running the chosen state through `resolveActiveSteps` is what gives append-only
 * resolution its two structural guarantees for free: the view is the latest
 * non-deleted version per `logical_id`, so it holds at most one active step per
 * `logical_id` and any step tombstoned in the chosen state stays
 * tombstoned and absent from the view.
 *
 * Returns `true` when the active view of every resolved recording can be derived,
 * and `false` when a resolved recording is structurally malformed (its `steps` is
 * not an array, so an Active View cannot be expressed) — which the caller treats
 * as an `apply-failed` abort rather than committing an inadmissible state.
 *
 * @param {import('./sync-types.js').UnitCopy} resolvedCopy - the chosen resolved state
 * @param {boolean} isRecordingLevel - true when the copy is a recording, false for a project
 * @returns {boolean}
 */
function canDeriveActiveView(resolvedCopy, isRecordingLevel) {
  try {
    if (isRecordingLevel) {
      if (!Array.isArray(resolvedCopy.steps)) return false;
      resolveActiveSteps(resolvedCopy);
      return true;
    }
    const recordings = Array.isArray(resolvedCopy.recordings) ? resolvedCopy.recordings : [];
    for (const recording of recordings) {
      if (!recording || !Array.isArray(recording.steps)) return false;
      resolveActiveSteps(recording);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Return a copy of `project` with the recording matching `recording_id` removed.
 * The project object and its `recordings` array are rebuilt (never mutated in
 * place) so a caller's prior reference stays intact. Used to express "accept the
 * deletion" of a recording as the adopted project state for the baseline.
 *
 * @param {object} project
 * @param {string} recording_id
 * @returns {object} a new project object without the named recording
 */
function removeRecordingFromProject(project, recording_id) {
  const recordings = Array.isArray(project.recordings) ? project.recordings : [];
  return {
    ...project,
    recordings: recordings.filter(
      (recording) => !(recording && recording.recording_id === recording_id),
    ),
  };
}

/**
 * Resolve a Conflict by adopting the user's explicitly chosen resolved state for
 * a diverged (or delete-vs-change) Unit. This is the ONLY place a conflicted
 * Unit's local data is changed, and it acts only on an explicit user choice — it
 * never runs during a sync cycle and never auto-decides an outcome.
 *
 * The caller supplies `resolvedState`, the state the user chose:
 *   - **Keep a project's own fields** — for a project present on both sides
 *     (the Conflict is on its name and metadata), the chosen copy's name and
 *     metadata are adopted onto the project as this device holds it, every
 *     recording left as it is; the agreement on those fields alone advances.
 *   - **Keep / merge** — a recording copy (recording-level Conflict) or the
 *     surviving project copy of a delete-vs-change Conflict, whose committed
 *     `steps` history is the chosen resolution, expressed through the latest active version per `logical_id`
 *     over an APPEND-ONLY history. The user encodes their per-`logical_id` choice
 *     by which record is the active (latest-`uuid`) version; they NEVER express it
 *     by dropping records. Accordingly the chosen state must RETAIN every step
 *     record present in both conflicting histories, and no other content under
 *     their identities. A state that would drop or change a record is rejected
 *     as `not-appendable`, because adopting it would lose a version. The one
 *     exception is where, under an identity both sides hold, the other side
 *     holds a content the chosen side lacks: the state holds the chosen side's
 *     records there, and the other's are discarded only once the person
 *     confirmed it (`needs-confirmation`, SP-16). "Keep the changed version" in a
 *     delete-vs-change Conflict is just this path with the surviving version as
 *     the chosen state.
 *   - **Accept the deletion** — the {@link DELETE_RESOLUTION} sentinel (any value
 *     with `deleted === true`). The Unit is removed from `projects` and the
 *     baseline advances **per-unit** to the resolved-against incoming version
 *     (or the entry is removed when that side is a deletion).
 *
 * In every case the baseline advances to the **resolved-against incoming
 * version** (`item.incoming`), applied **per-unit** — NOT to the adopted
 * keep/merge/delete state. A recording-level resolution touches only
 * that recording's baseline entry (siblings untouched), removing it when the
 * resolved-against incoming side is a deletion; keeping a version of a project
 * present on both sides advances the agreement on its own fields alone, each
 * recording's entry left as it was; any other project-level resolution
 * advances (or clears) the whole project baseline. Consequently a keep-incoming
 * choice reads as `already-converged` next cycle (nothing pushed), a keep-local or
 * merge choice reads as `changed-local-outgoing` (pushed), and a delete-vs-change
 * keep-survivor reads as local-new (pushed, re-propagating the survivor) — and a
 * server that moved again re-classifies as a fresh Conflict.
 * Resolution itself pushes nothing.
 *
 * Resolution defaults to NEITHER: an absent `resolvedState` is rejected as
 * `no-resolution` without touching state, so the choice is always explicit.
 *
 * Ordering for atomicity: the routing guard, the
 * explicit-input check, the recoverable clone of the chosen state, the
 * append-only superset check, and the Active-View derivation all run BEFORE any
 * part of `state` or `projects` is mutated. If any of them fails the resolution
 * aborts with the store and projects left entirely unchanged and the Conflict
 * still pending — both versions stay intact until the baseline is advanced and
 * the item cleared. On a recording's keep path both sides' step records stay
 * AFTER resolution (the adopted history holds every record of both, apart from
 * a discard the person confirmed); a project kept on both sides leaves every
 * recording as this device holds it; only the kept side's name and metadata
 * are kept (SP-16). The retained incoming Sync_Snapshot, when present, is
 * surfaced on the result as an extra recovery handle.
 *
 * @param {import('./sync-types.js').SyncState} state - the loaded SyncState; its
 *   `baselines` and `conflicts` maps are mutated in place only on success
 * @param {object[]} projects - the local projects array (never mutated in place)
 * @param {import('./sync-types.js').UnitRef} unitRef - the Unit to resolve
 * @param {(import('./sync-types.js').UnitCopy | { deleted: true } | null)} resolvedState
 *   the chosen resolved state, the {@link DELETE_RESOLUTION} sentinel, or null/
 *   undefined to reject as `no-resolution`
 * @param {{ now?: () => number, keep?: 'local'|'incoming', discardOtherVersions?: string[], shown?: string }} [options] -
 *   `now`, the clock source for the baseline stamp (injectable for tests;
 *   defaults to `Date.now`); `keep`, the side the person chose;
 *   `discardOtherVersions`, the uuids of the step records whose other version
 *   the person confirmed discarding (sync-protocol SP-16): a keep whose
 *   discards are not exactly those is rejected as `needs-confirmation`; and
 *   `shown`, the Conflict as the person saw it ({@link shownItemDigest}):
 *   when given, any decision, the deletion included, on a Conflict that has
 *   changed since is rejected as `stale`
 * @returns {ResolutionResult}
 */
export function resolveConflict(state, projects, unitRef, resolvedState, options = {}) {
  const now = options.now ?? Date.now;
  const currentProjects = Array.isArray(projects) ? projects : [];

  // 1. Routing guard: act only on a Conflict item.
  const { kind, item } = itemNow(state, unitRef, currentProjects);
  if (kind !== 'conflict') {
    return {
      ok: false,
      kind,
      reason: kind === null ? 'not-found' : 'wrong-interface',
      item,
      projects: currentProjects,
    };
  }

  const isRecordingLevel = item.recording_id != null;

  // A decision taken on the conflict view is carried out only on the Conflict
  // it showed ({@link shownItemDigest}): a sync or an edit here that changed a
  // side while the person decided, a side become a deletion included, makes the
  // decision stale, on the keep and the deletion path alike (SP-16).
  if (options.shown !== undefined && options.shown !== shownItemDigest(item)) {
    return { ok: false, kind: 'conflict', reason: 'stale', item, projects: currentProjects };
  }

  // 2. Require an explicit choice: resolution never defaults
  //    to keep or delete, so an absent resolved state is rejected unchanged.
  if (resolvedState == null) {
    return {
      ok: false,
      kind: 'conflict',
      reason: 'no-resolution',
      item,
      projects: currentProjects,
    };
  }

  // The retained incoming Sync_Snapshot (landed on pull) stays in place through
  // resolution and is surfaced as a recovery handle. It is never cleared
  // here — only the Conflict item is cleared on success.
  const retained = (state.snapshots && state.snapshots[item.project_id]) ?? null;

  // ── Accept-the-deletion path ────────────────────────────────────────
  if (resolvedState.deleted === true) {
    if (isRecordingLevel) {
      // Remove the recording from its project (idempotent if already absent).
      const index = currentProjects.findIndex(
        (project) => project && project.project_id === item.project_id,
      );
      let nextProjects = currentProjects;
      if (index >= 0) {
        const adoptedProject = removeRecordingFromProject(
          currentProjects[index],
          item.recording_id,
        );
        nextProjects = currentProjects.map((project, i) =>
          i === index ? adoptedProject : project,
        );
      }
      // Advance the baseline PER-UNIT to the RESOLVED-AGAINST INCOMING version,
      // not to the adopted (deletion) state: set the recording's
      // baseline entry to `item.incoming`, or REMOVE it when the resolved-against
      // incoming side is itself a deletion so the settled deletion (or
      // the kept survivor) reads correctly on the next cycle. Siblings untouched.
      advanceRecordingBaselineEntry(state, item.project_id, item.recording_id, item.incoming, now);
      clearDecidedItem(state, unitRef, item);
      return {
        ok: true,
        kind: 'conflict',
        reason: null,
        item,
        projects: nextProjects,
        removed: true,
        retained,
      };
    }

    // Project-level deletion: remove the whole project locally. Advance the
    // project baseline PER-UNIT to the resolved-against incoming project, or
    // clear it when the resolved-against incoming side is a deletion.
    const nextProjects = currentProjects.filter(
      (project) => !(project && project.project_id === item.project_id),
    );
    advanceProjectBaselineEntry(state, item.project_id, item.incoming, now);
    clearDecidedItem(state, unitRef, item);
    forgetProject(state, item.project_id);
    return {
      ok: true,
      kind: 'conflict',
      reason: null,
      item,
      projects: nextProjects,
      removed: true,
      retained,
    };
  }

  // ── Keep / merge path: adopt the chosen resolved state ──────────────────────

  // Build a recoverable copy of the chosen state BEFORE any mutation. A state
  // that cannot be retained (not JSON-serializable) aborts as `apply-failed`
  // with the store and projects unchanged.
  let resolvedCopy;
  try {
    resolvedCopy = deepCopy(resolvedState);
  } catch {
    return { ok: false, kind: 'conflict', reason: 'apply-failed', item, projects: currentProjects };
  }

  // A project present on both sides diverged on its own name and metadata (the
  // project Unit, recordings excluded; sync-protocol SP-9): keeping a version
  // adopts the chosen side's own fields onto the project as this device holds
  // it, and leaves every recording as it is here, each settled by its own
  // classification on the next cycle (SP-16).
  if (!isRecordingLevel && item.local != null && item.incoming != null) {
    const index = currentProjects.findIndex(
      (project) => project && project.project_id === item.project_id,
    );
    if (typeof resolvedCopy.name !== 'string') {
      return {
        ok: false,
        kind: 'conflict',
        reason: 'apply-failed',
        item,
        projects: currentProjects,
      };
    }
    const adoptedProject = withProjectFields(currentProjects[index], resolvedCopy);
    const nextProjects = currentProjects.map((project, i) =>
      i === index ? adoptedProject : project,
    );
    // The agreement on the project's own fields alone advances to the
    // resolved-against incoming copy; each recording's entry stays.
    advanceProjectFieldsBaselineEntry(state, item.project_id, item.incoming, now);
    clearDecidedItem(state, unitRef, item);
    return { ok: true, kind: 'conflict', reason: null, item, projects: nextProjects, retained };
  }

  // Structural check: the chosen state must carry the history at the right
  // granularity (a recording's `steps` / a project's `recordings`). A malformed
  // chosen state aborts unchanged.
  if (
    isRecordingLevel ? !Array.isArray(resolvedCopy.steps) : !Array.isArray(resolvedCopy.recordings)
  ) {
    return { ok: false, kind: 'conflict', reason: 'apply-failed', item, projects: currentProjects };
  }

  // Append-only safety (SP-16): the chosen state holds every step record of
  // either conflicting history, with its identity and its content, and no
  // other content under that identity; a state that drops or changes one is
  // rejected as `not-appendable` and the Conflict is left unresolved.
  // Histories are never auto-unioned here — the caller supplies the explicit
  // superset that encodes the person's per-`logical_id` active-version choice.
  // The one exception: where, under an identity both sides hold, the other
  // side holds a content the chosen side lacks, the state holds the chosen
  // side's records under it and discards those, carried out only when the
  // person named the side kept and confirmed discarding exactly those records;
  // otherwise the result names them (`discards`) and nothing changes.
  const identities = sidesByIdentity(item.local, item.incoming);
  const { sides, keys } = identities;
  const keep = options.keep === 'local' || options.keep === 'incoming' ? options.keep : null;
  const discards = [
    ...new Set(discardedIdentities(identities, keep).map((key) => sides.local.get(key).uuid)),
  ];
  const confirmed = new Set(
    Array.isArray(options.discardOtherVersions) ? options.discardOtherVersions : [],
  );
  const confirmedExactly =
    confirmed.size === discards.length && discards.every((uuid) => confirmed.has(uuid));
  if (discards.length > 0 && !(keep && confirmedExactly)) {
    return {
      ok: false,
      kind: 'conflict',
      reason: 'needs-confirmation',
      item,
      projects: currentProjects,
      discards,
    };
  }
  const held = stepRecordsByIdentity(resolvedCopy);
  const first = sides[keep ?? 'local'];
  const second = sides[keep === 'incoming' ? 'local' : 'incoming'];
  for (const key of keys) {
    const allowed = (first.get(key) ?? second.get(key)).contents;
    const contents = held.get(key)?.contents;
    if (
      !contents ||
      contents.size !== allowed.size ||
      ![...allowed].every((content) => contents.has(content))
    ) {
      return {
        ok: false,
        kind: 'conflict',
        reason: 'not-appendable',
        item,
        projects: currentProjects,
      };
    }
  }

  // Express the resolved state through the latest active version per `logical_id`
  // via resolveActiveSteps: this keeps tombstoned steps tombstoned
  // and yields at most one active step per `logical_id`. A state whose
  // Active View cannot be derived is malformed and aborts unchanged.
  if (!canDeriveActiveView(resolvedCopy, isRecordingLevel)) {
    return { ok: false, kind: 'conflict', reason: 'apply-failed', item, projects: currentProjects };
  }

  // Build the adopted full-project state from the recoverable copy.
  let adoptedProject;
  let nextProjects;
  if (isRecordingLevel) {
    const index = currentProjects.findIndex(
      (project) => project && project.project_id === item.project_id,
    );
    if (index < 0) {
      // No local project to apply the resolved recording into — cannot adopt
      // without risking an inconsistent state, so abort unchanged.
      return {
        ok: false,
        kind: 'conflict',
        reason: 'apply-failed',
        item,
        projects: currentProjects,
      };
    }
    adoptedProject = applyRecordingToProject(currentProjects[index], resolvedCopy);
    nextProjects = currentProjects.map((project, i) => (i === index ? adoptedProject : project));

    // Advance the baseline PER-UNIT to the RESOLVED-AGAINST INCOMING version
    // — NOT to the adopted (kept/merged) state. For a keep-incoming
    // choice the incoming version equals the adopted state, so the Unit becomes
    // `already-converged` next cycle and nothing is pushed; for a keep-local or
    // merge choice the adopted state differs from `item.incoming`, so the Unit
    // reads as `changed-local-outgoing` next cycle and is pushed. When the
    // resolved-against incoming side is a deletion (`item.incoming == null`, the
    // keep-survivor path of a delete-vs-change Conflict), the recording's baseline
    // entry is REMOVED so the kept survivor reads as local-new and is re-pushed.
    // Sibling baseline entries are untouched.
    advanceRecordingBaselineEntry(state, item.project_id, item.recording_id, item.incoming, now);
  } else {
    adoptedProject = resolvedCopy;
    const index = currentProjects.findIndex(
      (project) => project && project.project_id === item.project_id,
    );
    nextProjects =
      index >= 0
        ? currentProjects.map((project, i) => (i === index ? adoptedProject : project))
        : [...currentProjects, adoptedProject];

    // Project-level Unit: advance the whole project baseline to the resolved-
    // against incoming project, or clear it when the resolved-against incoming
    // side is a deletion.
    advanceProjectBaselineEntry(state, item.project_id, item.incoming, now);
  }

  // Clear the Conflict only now that adoption is guaranteed to succeed.
  // Resolution pushes nothing; the adopted state propagates on the next cycle,
  // except a project deleted here, which stays on the server (SP-16, SP-13).
  clearDecidedItem(state, unitRef, item);

  return { ok: true, kind: 'conflict', reason: null, item, projects: nextProjects, retained };
}
