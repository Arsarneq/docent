/**
 * classify-decision-table.property.test.js — Property test for the graded
 * classification decision table (the Conflict_Detector).
 *
 * The Conflict_Detector classifies each Unit (a Project, and each Recording
 * within it) on pull, against the project's last mutually-agreed Sync_Baseline,
 * into exactly one ClassKind. The classification is the safe-vs-ask decision
 * point of the whole feature, so it must be:
 *
 *   - TOTAL    — every combination of (local, incoming, baseline) presence and
 *                content-equality, with or without a lock, yields exactly one
 *                valid ClassKind (never undefined, never two).
 *   - CORRECT  — the assigned ClassKind matches the reference decision table and
 *                its precedence: `locked-skipped` first; then
 *                `already-converged`; then the deletion cases (a side absent but
 *                present in the baseline); then `brand-new`
 *                (no local counterpart and no baseline); then `changed-incoming`
 *                (local == baseline, incoming differs); then `changed-local-outgoing`
 *                (incoming == baseline, local differs — a routine outgoing change); then `diverged`. The `diverged` fall-through covers both
 *                the no-baseline local≠incoming case and the concurrent-push
 *                case where a second client overwrote the server copy from a common
 *                baseline, so the overwritten client's work is
 *                surfaced rather than silently dropped.
 *
 * The reference decision table below (`referenceClassify`) is an INDEPENDENT
 * re-derivation from the classification rules — it is the oracle the implementation
 * is checked against, not a copy of the implementation.
 *
 * Uses Node.js built-in test runner + fast-check (fast-check v4: no
 * `fc.hexaString` — `fc.uuid()` is used for ids).
 *
 */

// Classification decision table is total and correct

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { classifyProject, classifyUnit } from '../../conflict-detector.js';
import { digestProject } from '../../sync-digest.js';

// ─── The exhaustive set of valid classifications (ClassKind) ─────────────────

const VALID_KINDS = new Set([
  'already-converged',
  'brand-new',
  'changed-incoming',
  'changed-local-outgoing',
  'diverged',
  'locked-skipped',
  'deleted-local-clean',
  'deleted-remote-review',
  'deleted-both',
  'conflict-delete-vs-change',
]);

// ─── Reference decision table (the oracle) ───────────────────────────────────

/**
 * Independent re-derivation of the classification decision table,
 * applying the documented precedence by evaluation order. Each
 * digest is a content string or `null` (absent). This is the source of truth the
 * implementation is checked against.
 *
 * @param {string|null} dl - local digest, or null if absent
 * @param {string|null} di - incoming digest, or null if absent
 * @param {string|null} db - baseline digest, or null if none
 * @param {boolean} locked - true when this Unit is locked: a Locked_Recording,
 *   or a project absent on a side whose local copy holds one
 * @returns {string}
 */
function referenceClassify(dl, di, db, locked) {
  // a locked Unit is excluded from the merge regardless of any
  //        other signal (highest precedence).
  if (locked) return 'locked-skipped';

  const hasLocal = dl != null;
  const hasIncoming = di != null;
  const hasBaseline = db != null;

  // both sides present and equal ⇒ converged, regardless of baseline.
  if (hasLocal && hasIncoming && dl === di) return 'already-converged';

  // absent locally but present in baseline ⇒ a deliberate LOCAL deletion
  //       (the data model has no recording/project tombstone), never brand-new.
  if (!hasLocal && hasBaseline) {
    if (di === db) return 'deleted-local-clean'; // incoming unchanged ⇒ propagate
    if (!hasIncoming) return 'deleted-both'; // gone on both sides ⇒ agreed
    return 'conflict-delete-vs-change'; // deleted vs changed
  }

  // absent on the server but present in baseline ⇒ a SERVER deletion.
  if (!hasIncoming && hasBaseline) {
    if (dl === db) return 'deleted-remote-review'; // local unchanged ⇒ review
    return 'conflict-delete-vs-change'; // deleted vs changed
  }

  // no local counterpart and no baseline counterpart ⇒ genuinely new.
  if (!hasLocal) return 'brand-new';

  // local still matches baseline while incoming moved ⇒ review-and-accept.
  if (hasBaseline && dl === db && di !== db) return 'changed-incoming';

  // incoming still matches baseline while local moved ⇒ a routine outgoing
  //        change (the local side moved, the server is still at the last-agreed
  //        state). Pushed automatically, never deferred.
  if (hasBaseline && di === db && dl !== db) return 'changed-local-outgoing';

  // both present and differing, with both differing from the
  //                       baseline, OR no baseline at all (local != incoming with no
  //                       last-agreed state to attribute the change to either side)
  //                       ⇒ both sides moved / unknowable, including the
  //                       concurrent-push overwrite case.
  return 'diverged';
}

// ─── Generators ──────────────────────────────────────────────────────────────

// A small symbol pool for digests so every equality relationship between local,
// incoming and baseline (all equal, two equal, all different) arises frequently,
// plus `null` to exercise the absence (deletion / brand-new) branches.
const arbDigest = fc.constantFrom(null, 'A', 'B', 'C');

// Content variants used to build recordings/projects whose digests are equal iff
// the variant (and id) are equal — lets `classifyProject` compute real digests
// while the test still controls the equality lattice.
const arbVariant = fc.constantFrom('1', '2', '3');

const FIXED_CREATED_AT = '2024-01-01T00:00:00.000Z';

/** Build a recording whose digest is a deterministic function of (id, variant). */
function buildRecording(recording_id, variant) {
  return {
    recording_id,
    name: `rec-name-${variant}`,
    created_at: FIXED_CREATED_AT,
    steps: [
      { uuid: `uuid-${variant}`, logical_id: 'a', step_number: 0, actions: [], deleted: false },
    ],
  };
}

/** Build a project from a name variant and an ordered list of recordings. */
function buildProject(project_id, nameVariant, recordings) {
  return {
    project_id,
    name: `proj-name-${nameVariant}`,
    created_at: FIXED_CREATED_AT,
    recordings,
  };
}

// One recording "slot": a shared recording_id with an independently-chosen
// variant (or absent) on the local side, the incoming side, and the baseline,
// plus whether the recording is locked.
const arbSlot = fc.record({
  recording_id: fc.uuid(),
  local: fc.option(arbVariant, { nil: null }),
  incoming: fc.option(arbVariant, { nil: null }),
  baseline: fc.option(arbVariant, { nil: null }),
  locked: fc.boolean(),
});

// A whole scenario: a shared project_id, per-side presence of the project, a
// per-side project-name variant (to exercise project-metadata classification),
// and a set of recording slots with unique recording_ids.
const arbScenario = fc.record({
  project_id: fc.uuid(),
  localPresent: fc.boolean(),
  incomingPresent: fc.boolean(),
  baselinePresent: fc.boolean(),
  projNameLocal: arbVariant,
  projNameIncoming: arbVariant,
  projNameBaseline: arbVariant,
  slots: fc.uniqueArray(arbSlot, {
    selector: (s) => s.recording_id,
    minLength: 0,
    maxLength: 3,
  }),
});

/** Materialize a scenario into (local, incoming, baseline, lockedRecordingIds). */
function materialize(scenario) {
  const {
    project_id,
    localPresent,
    incomingPresent,
    baselinePresent,
    projNameLocal,
    projNameIncoming,
    projNameBaseline,
    slots,
  } = scenario;

  const recsFor = (side) =>
    slots.filter((s) => s[side] != null).map((s) => buildRecording(s.recording_id, s[side]));

  const local = localPresent ? buildProject(project_id, projNameLocal, recsFor('local')) : null;
  const incoming = incomingPresent
    ? buildProject(project_id, projNameIncoming, recsFor('incoming'))
    : null;
  const baselineProject = baselinePresent
    ? buildProject(project_id, projNameBaseline, recsFor('baseline'))
    : null;
  const baseline = baselineProject
    ? { digest: digestProject(baselineProject), agreedState: baselineProject }
    : null;

  const lockedRecordingIds = new Set(slots.filter((s) => s.locked).map((s) => s.recording_id));

  return { local, incoming, baseline, lockedRecordingIds };
}

describe('Classification decision table is total and correct', () => {
  it('classifyUnit assigns exactly one valid ClassKind matching the reference table for every digest/lock combination', () => {
    fc.assert(
      fc.property(arbDigest, arbDigest, arbDigest, fc.boolean(), (dl, di, db, locked) => {
        const kind = classifyUnit(dl, di, db, locked);
        // TOTAL: always a single valid classification.
        assert.ok(VALID_KINDS.has(kind), `classifyUnit produced an invalid kind: ${kind}`);
        // CORRECT: matches the independent reference decision table (incl. precedence).
        assert.equal(kind, referenceClassify(dl, di, db, locked));
      }),
      { numRuns: 500 },
    );
  });

  it('classifyUnit is exhaustively correct over the entire (local, incoming, baseline, locked) lattice', () => {
    const pool = [null, 'A', 'B', 'C'];
    for (const dl of pool) {
      for (const di of pool) {
        for (const db of pool) {
          for (const locked of [false, true]) {
            const kind = classifyUnit(dl, di, db, locked);
            assert.ok(
              VALID_KINDS.has(kind),
              `invalid kind ${kind} for (${dl},${di},${db},${locked})`,
            );
            assert.equal(
              kind,
              referenceClassify(dl, di, db, locked),
              `mismatch for (local=${dl}, incoming=${di}, baseline=${db}, locked=${locked})`,
            );
          }
        }
      }
    }
  });

  it('classifyProject assigns each Unit exactly one valid classification consistent with the decision table', () => {
    fc.assert(
      fc.property(arbScenario, (scenario) => {
        const { local, incoming, baseline, lockedRecordingIds } = materialize(scenario);
        const results = classifyProject(local, incoming, baseline, lockedRecordingIds);

        const seenRefs = new Set();
        for (const c of results) {
          // TOTAL: every emitted Unit carries a single valid classification.
          assert.ok(VALID_KINDS.has(c.kind), `classifyProject produced an invalid kind: ${c.kind}`);

          // Exactly one classification per Unit (no duplicate unitRefs).
          assert.ok(!seenRefs.has(c.unitRef), `duplicate classification for unitRef ${c.unitRef}`);
          seenRefs.add(c.unitRef);

          // CORRECT: the decision table applied to the digests classifyProject
          // reports for this Unit must reproduce the reported kind. A recording-
          // level Unit is locked iff its id is in the locked set. A project-level
          // Unit is locked iff a side of the project is absent and the local
          // copy holds a recording in the locked set; the project's metadata
          // Unit, emitted with both sides present, is never locked.
          const sideAbsent = local == null || incoming == null;
          const holdsLock = (local?.recordings ?? []).some((r) =>
            lockedRecordingIds.has(r.recording_id),
          );
          const locked =
            c.recording_id == null
              ? sideAbsent && holdsLock
              : lockedRecordingIds.has(c.recording_id);
          assert.equal(
            c.kind,
            referenceClassify(c.digestLocal, c.digestIncoming, c.digestBaseline, locked),
            `classifyProject kind for ${c.unitRef} disagrees with the decision table`,
          );
        }
      }),
      { numRuns: 300 },
    );
  });

  it('classifyProject reports a recording equal on both sides as already-converged when its baseline entry differs or is missing', () => {
    const P = '018f0000-0000-7000-8000-000000000969';
    const MOVED = '018f0000-0000-7000-8000-0000000009b1';
    const AGREED = '018f0000-0000-7000-8000-0000000009b2';
    const UNAGREED = '018f0000-0000-7000-8000-0000000009b3';
    const SIBLING = '018f0000-0000-7000-8000-0000000009b4';
    const baselineProject = buildProject(P, '1', [
      buildRecording(MOVED, '1'),
      buildRecording(AGREED, '1'),
      buildRecording(SIBLING, '1'),
    ]);
    const baseline = { digest: digestProject(baselineProject), agreedState: baselineProject };
    const both = [buildRecording(MOVED, '2'), buildRecording(AGREED, '1')];
    const local = buildProject(P, '1', [
      ...both,
      buildRecording(UNAGREED, '1'),
      buildRecording(SIBLING, '1'),
    ]);
    const incoming = buildProject(P, '1', [
      ...both,
      buildRecording(UNAGREED, '1'),
      buildRecording(SIBLING, '2'),
    ]);

    const kinds = Object.fromEntries(
      classifyProject(local, incoming, baseline, new Set()).map((c) => [c.recording_id, c.kind]),
    );

    assert.deepEqual(kinds, {
      [MOVED]: 'already-converged',
      [UNAGREED]: 'already-converged',
      [SIBLING]: 'changed-incoming',
    });
  });

  it("classifyProject reports the project's own fields equal on both sides as already-converged only where the baseline agreed on other ones", () => {
    const P = '018f0000-0000-7000-8000-00000000096a';
    const R = '018f0000-0000-7000-8000-0000000009d1';
    const local = buildProject(P, '2', [buildRecording(R, '1')]);
    const incoming = buildProject(P, '2', [buildRecording(R, '2')]);
    const ownKinds = (agreedState) =>
      classifyProject(
        local,
        incoming,
        { digest: digestProject(agreedState), agreedState },
        new Set(),
      )
        .filter((c) => c.recording_id == null)
        .map((c) => c.kind);

    assert.deepEqual(ownKinds(buildProject(P, '1', [buildRecording(R, '1')])), [
      'already-converged',
    ]);
    assert.deepEqual(ownKinds(buildProject(P, '2', [buildRecording(R, '1')])), []);
    assert.deepEqual(ownKinds({ project_id: P, recordings: [buildRecording(R, '1')] }), []);
  });

  it('classifies the concurrent-push case as diverged', () => {
    // Two clients edit the same recording from a common baseline; client A edits
    // locally, client B overwrites the server. When A pulls: local != incoming,
    // local != baseline, incoming != baseline ⇒ diverged (A's work surfaced).
    const baseline = 'common-baseline';
    const localEdit = 'client-A-edit';
    const incomingOverwrite = 'client-B-overwrite';
    assert.equal(classifyUnit(localEdit, incomingOverwrite, baseline, false), 'diverged');
  });

  it('covers each decision-table branch with a concrete example', () => {
    // locked-skipped — beats every other signal, even full equality.
    assert.equal(classifyUnit('A', 'A', 'A', true), 'locked-skipped');
    // already-converged — equal regardless of baseline.
    assert.equal(classifyUnit('A', 'A', 'B', false), 'already-converged');
    assert.equal(classifyUnit('A', 'A', null, false), 'already-converged');
    // deleted-local-clean — absent local, incoming == baseline.
    assert.equal(classifyUnit(null, 'A', 'A', false), 'deleted-local-clean');
    // deleted-both — absent on both sides, present in baseline.
    assert.equal(classifyUnit(null, null, 'A', false), 'deleted-both');
    // conflict-delete-vs-change, local deleted — absent local, incoming changed.
    assert.equal(classifyUnit(null, 'B', 'A', false), 'conflict-delete-vs-change');
    // deleted-remote-review — absent incoming, local == baseline.
    assert.equal(classifyUnit('A', null, 'A', false), 'deleted-remote-review');
    // conflict-delete-vs-change, server deleted — absent incoming, local changed.
    assert.equal(classifyUnit('B', null, 'A', false), 'conflict-delete-vs-change');
    // brand-new — no local counterpart, no baseline.
    assert.equal(classifyUnit(null, 'A', null, false), 'brand-new');
    // changed-incoming — local == baseline, incoming moved.
    assert.equal(classifyUnit('A', 'B', 'A', false), 'changed-incoming');
    // changed-local-outgoing — incoming == baseline, local moved.
    assert.equal(classifyUnit('B', 'A', 'A', false), 'changed-local-outgoing');
    // diverged — both present, differ, both differ from baseline.
    assert.equal(classifyUnit('A', 'B', 'C', false), 'diverged');
    // diverged with no baseline — both present and differ, never agreed.
    assert.equal(classifyUnit('A', 'B', null, false), 'diverged');
  });
});
