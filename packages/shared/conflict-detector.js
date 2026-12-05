/**
 * conflict-detector.js — Graded classification (the Conflict_Detector)
 *
 * The Conflict_Detector classifies each Unit (a Project, and each Recording
 * within it) on pull, against the project's last mutually-agreed Sync_Baseline,
 * into exactly one of the classifications in {@link ClassKind}. Classification
 * is the safe-vs-ask decision point of the whole feature: it decides what the
 * orchestrator may apply automatically (auto-add a brand-new unit, advance a
 * baseline on agreement, propagate an agreed deletion) versus what must be
 * deferred to the user (Review-and-Accept for an incoming change to an existing
 * recording, a Conflict for a divergence or a delete-vs-change).
 *
 * This module is PURE LOGIC. `classifyProject` takes only data —
 * the local project, the incoming (pulled) project, the per-project
 * {@link BaselineRecord}, and the set of locked recording ids — and returns
 * {@link UnitClassification} records. It performs no I/O, invokes no user-input
 * hook, and is deterministic: identical inputs always yield identical output, so
 * the Chrome extension and the desktop app classify identically.
 *
 * ── Content identity, not timestamps ────────────────────────────────────────
 * Against an opaque last-write-wins server, `last_modified` is unreliable, so
 * classification compares canonical CONTENT DIGESTS (see sync-digest.js). A
 * Unit's name and metadata are folded into its digest, so a name-only or
 * metadata-only change is classified by the same rules as any other change.
 *
 * ── Unit decomposition ──────────────────────────────────────────────────────
 * A project is reconciled at two granularities so each outcome is unambiguous
 * and never double-counted:
 *
 *   - Whole-project lifecycle. When a project is brand-new, deleted on a side,
 *     or fully converged, the whole project is one Unit (full `digestProject`):
 *     a brand-new project is auto-added with all its recordings; a deleted
 *     project is removed with all its recordings; a fully-converged project
 *     advances/repairs its baseline.
 *
 *   - Sub-units, when the project is present on BOTH sides but differs. Then the
 *     project decomposes into:
 *       • a project-metadata Unit (name + metadata only, recordings excluded),
 *         so a project metadata change is classified independently of any
 *         recording change; and
 *       • one Unit per recording (`digestRecording`), so each recording is
 *         reconciled on its own.
 *     This keeps the units DISJOINT — the project-metadata digest and each
 *     recording digest measure non-overlapping slices of content — which is what
 *     lets a single recording change become exactly one recording-level outcome
 *     rather than also dragging the whole project into a deferral.
 *
 * ── Precedence ───────────────────────────────────────────────────────
 * For every Unit the decision table in {@link classifyUnit} applies the most
 * specific match in this order, encoded by evaluation order:
 *   1. `locked-skipped`            — a locked Unit is never touched: a locked
 *                                    recording, or a project absent on a side
 *                                    that holds one
 *   2. `already-converged`         — local and incoming present and equal,
 *                                    regardless of baseline
 *   3. deletion cases              — a side absent but the Unit is present in the
 *                                    baseline: `deleted-local-clean`,
 *                                    `deleted-both`,
 *                                    `deleted-remote-review`,
 *                                    `conflict-delete-vs-change`; the
 *                                    orchestrator reads the last for a
 *                                    recording deleted here whose pulled
 *                                    version this client sent as
 *                                    `deleted-local-clean` (sync-protocol SP-10)
 *   4. `brand-new`                 — no local counterpart and no baseline; the
 *                                    orchestrator reads a recording this client
 *                                    sent a version of as a deletion here
 *                                    instead (sync-protocol SP-10)
 *   5. `changed-incoming`          — local == baseline, incoming differs
 *   6. `changed-local-outgoing`    — incoming == baseline, local differs ⇒ a
 *                                    routine outgoing change to push, never a
 *                                    deferral
 *   7. `diverged`                  — both present and differing, and either
 *                                    both differ from the baseline (which covers
 *                                    a second client overwriting the server copy
 *                                    from a common baseline) or there is no
 *                                    baseline. The orchestrator replaces this
 *                                    result with `changed-local-outgoing`
 *                                    where SP-10 attributes the change to
 *                                    this side
 *
 * The local-counterpart change cases (steps 5–6) and `diverged` (step 7) are
 * exactly the cases in which the Unit is present on both sides; their order is
 * what distinguishes a one-sided change (only local moved, or only incoming
 * moved) from a both-sides divergence.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { digestProject, digestRecording, digestProjectMetadata } from './sync-digest.js';
import { getRecordingBaselineDigests, holdsProjectAgreement } from './sync-baseline.js';

/**
 * The pure decision table over a Unit's three content digests. Returns the one
 * {@link ClassKind} that applies, following the precedence encoded by
 * evaluation order. Any of the digests may be `null`: a `null` local digest
 * means the Unit has no local counterpart, a `null` incoming digest means it is
 * absent on the server side, and a `null` baseline digest means there is no
 * last-agreed state for it.
 *
 * This function has no notion of projects vs recordings — it is the shared core
 * applied to every Unit at every granularity — which is what guarantees
 * identical, deterministic classification across platforms.
 *
 * @param {string|null} digestLocal - digest of the local version, or null if absent
 * @param {string|null} digestIncoming - digest of the incoming version, or null if absent
 * @param {string|null} digestBaseline - digest from the baseline, or null if none
 * @param {boolean} [locked=false] - true when this Unit is locked: a
 *   Locked_Recording, or a project absent on a side whose local copy holds one
 * @returns {import('./sync-types.js').ClassKind}
 */
export function classifyUnit(digestLocal, digestIncoming, digestBaseline, locked = false) {
  // 1. A locked Unit is excluded from the merge regardless of any other
  //    signal — highest precedence.
  if (locked) return 'locked-skipped';

  const hasLocal = digestLocal != null;
  const hasIncoming = digestIncoming != null;
  const hasBaseline = digestBaseline != null;

  // 2. already-converged: both sides present and equal, regardless of the
  //    baseline — identical content means the sides agree even if neither
  //    matches the recorded baseline.
  if (hasLocal && hasIncoming && digestLocal === digestIncoming) {
    return 'already-converged';
  }

  // 3a. Absent locally but present in the baseline ⇒ a deliberate LOCAL deletion
  //     (the data model has no recording/project tombstone), never brand-new.
  if (!hasLocal && hasBaseline) {
    // Incoming unchanged from the agreed state ⇒ propagate the deletion: a
    // recording's is pushed; a project's stays on the server (SP-13).
    if (digestIncoming === digestBaseline) return 'deleted-local-clean';
    // Gone on both sides ⇒ the deletion is agreed.
    if (!hasIncoming) return 'deleted-both';
    // Deleted locally, changed on the server ⇒ delete-vs-change Conflict.
    return 'conflict-delete-vs-change';
  }

  // 3b. Absent on the server but present in the baseline ⇒ a SERVER deletion.
  if (!hasIncoming && hasBaseline) {
    // Local unchanged from the agreed state ⇒ review the deletion.
    if (digestLocal === digestBaseline) return 'deleted-remote-review';
    // Deleted on the server, changed locally ⇒ delete-vs-change Conflict.
    return 'conflict-delete-vs-change';
  }

  // 4. No local counterpart and no baseline counterpart ⇒ genuinely new,
  //    never previously agreed.
  if (!hasLocal) {
    return 'brand-new';
  }

  // 5. Local still matches the baseline while the incoming version moved ⇒ an
  //    incoming change to an unchanged local recording.
  if (hasBaseline && digestLocal === digestBaseline && digestIncoming !== digestBaseline) {
    return 'changed-incoming';
  }

  // 6. Incoming still matches the baseline while the local version moved ⇒ a
  //    routine outgoing change: the local side moved, the server is still at the
  //    last-agreed state. Pushed automatically, never deferred.
  if (hasBaseline && digestIncoming === digestBaseline && digestLocal !== digestBaseline) {
    return 'changed-local-outgoing';
  }

  // 7. Both sides present and differing, and either both diverge from the
  //    baseline (including the concurrent-push overwrite case) or there is no
  //    baseline. This function has no kept versions, so it reads no side as the
  //    one that moved; the orchestrator applies SP-10's attribution to its result.
  return 'diverged';
}

/**
 * Collect the de-duplicated, deterministically-ordered list of `recording_id`s
 * present across the given projects (local first, then incoming, then the agreed
 * baseline). Order is derived solely from the inputs, so the enumeration — and
 * therefore `classifyProject`'s output order — is deterministic.
 *
 * @param {...(object|null)} projects - projects to scan, in priority order
 * @returns {string[]} unique recording ids in first-seen order
 */
function collectRecordingIds(...projects) {
  const ids = [];
  const seen = new Set();
  for (const project of projects) {
    const recordings = Array.isArray(project?.recordings) ? project.recordings : [];
    for (const recording of recordings) {
      const id = recording?.recording_id;
      if (id == null || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Find a recording by id within a project, or null when absent (or when the
 * project itself is absent).
 *
 * @param {object|null} project
 * @param {string} recording_id
 * @returns {object|null}
 */
function findRecording(project, recording_id) {
  const recordings = Array.isArray(project?.recordings) ? project.recordings : [];
  return (
    recordings.find((recording) => recording && recording.recording_id === recording_id) ?? null
  );
}

/**
 * Build a {@link UnitClassification} record. `recording_id` is `null` for a
 * project-level Unit, in which case the `unitRef` is just the `project_id`;
 * otherwise the `unitRef` is `"<project_id>:<recording_id>"`.
 *
 * @param {string} project_id
 * @param {string|null} recording_id
 * @param {import('./sync-types.js').ClassKind} kind
 * @param {string|null} digestLocal
 * @param {string|null} digestIncoming
 * @param {string|null} digestBaseline
 * @returns {import('./sync-types.js').UnitClassification}
 */
function makeClassification(
  project_id,
  recording_id,
  kind,
  digestLocal,
  digestIncoming,
  digestBaseline,
) {
  const unitRef = recording_id == null ? project_id : `${project_id}:${recording_id}`;
  return { unitRef, project_id, recording_id, kind, digestLocal, digestIncoming, digestBaseline };
}

/**
 * Classify one project and the recordings within it against its Sync_Baseline.
 *
 * Returns one {@link UnitClassification} per Unit that needs the orchestrator to
 * act or to record agreement. The result is the input to every automatic and
 * deferred outcome the orchestrator applies; it never mutates its arguments and
 * never performs I/O.
 *
 * What is returned, by case:
 *   - Whole-project converged (both present, full digests equal) ⇒ a single
 *     project-level `already-converged` (so the baseline is advanced/repaired,
 *     unit by unit where the orchestrator holds a stored item). No sub-units
 *     are emitted.
 *   - A side is absent (deletion or brand-new project) ⇒ a single project-level
 *     classification from the decision table. No sub-units are
 *     emitted: a brand-new project carries its recordings with it and a deleted
 *     project removes them. Where the local copy holds a locked recording, that
 *     project-level Unit is locked too (`locked-skipped`): the deletion would
 *     remove the open recording, so it is neither applied nor offered while the
 *     lock holds. A project present only locally with no baseline is
 *     purely local-new work and yields NO classification (it is just pushed).
 *   - Project present on both sides but differing ⇒ a project-metadata Unit,
 *     emitted when the metadata differs between the sides, or, equal on both
 *     sides, as `already-converged` where the baseline holds an agreement on
 *     the project's own fields that differs (a baseline recorded through a
 *     recording's agreement alone holds none, so those fields agree only when
 *     the WHOLE project converges); plus one Unit per recording present on a side or in the baseline: a
 *     locked recording is `locked-skipped`, so the orchestrator can record that
 *     it was excluded; a recording equal on both sides whose baseline entry
 *     differs or is missing is `already-converged`, so the orchestrator can
 *     record the agreement on that recording alone (it leaves the unit as it
 *     was while a review or conflict retaining another version is stored for
 *     it); a recording equal on both sides
 *     and to its baseline entry, and a recording that exists only locally with
 *     no baseline (local-new work), are omitted.
 *
 * @param {import('./sync-types.js').ProjectCopy | object | null} local - the
 *   local project, or null when there is no local counterpart
 * @param {import('./sync-types.js').ProjectCopy | object | null} incoming - the
 *   pulled project, or null when it is absent on the server side
 * @param {import('./sync-types.js').BaselineRecord | null} baseline - the
 *   per-project baseline (typically from `getBaseline`), or null when none
 * @param {Set<string>} [lockedRecordingIds] - the set of `recording_id`s open in
 *   the Recording_View; each is a Locked_Recording excluded from the merge
 * @returns {import('./sync-types.js').UnitClassification[]}
 */
export function classifyProject(local, incoming, baseline, lockedRecordingIds) {
  const locked = lockedRecordingIds instanceof Set ? lockedRecordingIds : new Set();
  const results = [];

  const localPresent = local != null;
  const incomingPresent = incoming != null;
  const hasBaseline = baseline != null;

  const project_id =
    local?.project_id ?? incoming?.project_id ?? baseline?.agreedState?.project_id ?? null;
  const baselineDigest = hasBaseline ? (baseline.digest ?? null) : null;

  // ── (1) Whole-project convergence ──────────────────────────────────────────
  // Both sides present and fully equal: the project (metadata AND every
  // recording) agrees, so advance/repair the baseline to this agreed state.
  // No sub-units are needed.
  if (localPresent && incomingPresent) {
    const fullLocal = digestProject(local);
    const fullIncoming = digestProject(incoming);
    if (fullLocal === fullIncoming) {
      results.push(
        makeClassification(
          project_id,
          null,
          'already-converged',
          fullLocal,
          fullIncoming,
          baselineDigest,
        ),
      );
      return results;
    }
  }

  // ── (2) Whole-project lifecycle when a side is absent ───────────────────────
  // A project absent on one side is a brand-new project (no baseline) or a
  // deliberate deletion (present in the baseline) — handled at whole-project
  // granularity. The Unit is locked when the local copy holds a locked
  // recording, since the project's whole lifecycle carries that recording with
  // it. A project present only locally with no baseline is
  // local-new work with nothing inbound to reconcile, so it yields nothing.
  if (!localPresent || !incomingPresent) {
    if (incomingPresent || hasBaseline) {
      const dl = localPresent ? digestProject(local) : null;
      const di = incomingPresent ? digestProject(incoming) : null;
      const holdsLock = (local?.recordings ?? []).some((r) => r && locked.has(r.recording_id));
      const kind = classifyUnit(dl, di, baselineDigest, holdsLock);
      results.push(makeClassification(project_id, null, kind, dl, di, baselineDigest));
    }
    return results;
  }

  // ── (3) Project present on both sides but differing ⇒ descend ───────────────
  // (a) Project-metadata Unit (recordings excluded). Equal on both sides, it
  //     is `already-converged` only where the baseline holds an agreement on
  //     the project's own fields that differs, so the orchestrator can record
  //     the agreement on that unit alone, unless a review or conflict is stored
  //     for it, which stays until the whole project is equal (sync-protocol
  //     SP-9, SP-10); a baseline
  //     recorded through a recording's agreement alone holds none, and the
  //     project's own fields then agree only when the whole project does.
  const metaLocal = digestProjectMetadata(local);
  const metaIncoming = digestProjectMetadata(incoming);
  const metaBaseline = hasBaseline ? digestProjectMetadata(baseline.agreedState) : null;
  const metaAgreed = holdsProjectAgreement(baseline);
  const metaKind = classifyUnit(metaLocal, metaIncoming, metaBaseline, false);
  if (metaKind !== 'already-converged' || (metaAgreed && metaBaseline !== metaIncoming)) {
    results.push(
      makeClassification(project_id, null, metaKind, metaLocal, metaIncoming, metaBaseline),
    );
  }

  // (b) Recording-level Units across the union of local, incoming, and agreed
  //     recording ids.
  const baselineProject = hasBaseline ? baseline.agreedState : null;
  const baselineDigests = getRecordingBaselineDigests(baseline);
  for (const recording_id of collectRecordingIds(local, incoming, baselineProject)) {
    const localRec = findRecording(local, recording_id);
    const incomingRec = findRecording(incoming, recording_id);
    const dl = localRec ? digestRecording(localRec) : null;
    const di = incomingRec ? digestRecording(incomingRec) : null;
    const db = baselineDigests.get(recording_id) ?? null;

    // A recording present only locally with no agreed state is local-new work:
    // nothing inbound to reconcile and no baseline indicating a deletion, so it
    // is simply pushed on the outbound phase and not classified here.
    if (di == null && db == null) continue;

    // A locked recording is `locked-skipped` (never `already-converged`), so
    // the orchestrator records its exclusion. A recording equal on both sides
    // is `already-converged`, so the orchestrator can record the agreement on
    // it (sync-protocol SP-9, SP-10) whatever its siblings' outcomes are,
    // unless a review or conflict retaining another version is stored for it;
    // one whose baseline entry already holds that agreement is omitted, and
    // the orchestrator reads only the stored items of such recordings.
    const isLocked = locked.has(recording_id);
    const kind = classifyUnit(dl, di, db, isLocked);
    if (kind === 'already-converged' && db === di) continue;
    results.push(makeClassification(project_id, recording_id, kind, dl, di, db));
  }

  return results;
}
