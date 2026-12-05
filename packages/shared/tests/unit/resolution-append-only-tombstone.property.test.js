/**
 * resolution-append-only-tombstone.property.test.js — Property test for the
 * append-only and tombstone safety guarantees of Conflict_Resolution
 * (`resolveConflict`).
 *
 * Resolving a recording adopts the user's explicitly chosen resolved state. That
 * adoption must never corrupt the append-only step model that the rest of Docent
 * depends on (`session.js`): the resolved history must RETAIN every step record
 * present in both conflicting histories (it is expressed through the latest
 * active version per `logical_id` over an append-only history, never by dropping
 * records), and any step tombstoned in the chosen state must STAY tombstoned —
 * a deleted step is never resurrected back into the user-visible Active View.
 *
 * This property drives `resolveConflict` over arbitrary CONFLICTING step
 * histories — built with re-records (multiple version records sharing a
 * `logical_id`) and tombstones (`deleted: true` records) split across the local
 * and incoming sides — and a chosen resolved state that is an append-only
 * superset of both. For any such resolution it asserts:
 *
 *   1. APPEND-ONLY — the resolved recording's step history is a superset
 *      of the input records: every step `uuid` present in either conflicting
 *      history survives into the resolved history. A chosen state that DROPS a
 *      record from the conflicting histories is rejected as `not-appendable` and
 *      leaves the store and projects entirely unchanged (a second property).
 *   2. AT MOST ONE ACTIVE STEP PER `logical_id` — the Active View produced
 *      by `resolveActiveSteps` contains no `logical_id` twice.
 *   3. TOMBSTONES STAY TOMBSTONED — for every `logical_id` whose latest
 *      version (highest `uuid`) in the chosen state is a tombstone, that
 *      `logical_id` is absent from the Active View; and every `logical_id` whose
 *      latest version is live surfaces, as that exact active version.
 *
 * Uses the Node.js built-in test runner + fast-check (fast-check v4: `fc.uuid()`
 * for ids), mirroring the generator conventions in the sibling property tests.
 *
 */

// Resolution preserves append-only history and never resurrects tombstones

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';

import {
  resolveConflict,
  DELETE_RESOLUTION,
  shownConflictDigest,
} from '../../conflict-resolution.js';
import { buildResolvedState } from '../../sync-conflict-ui.js';
import { createEmptySyncState, upsertConflict, getItem } from '../../sync-store.js';
import { getBaseline } from '../../sync-baseline.js';
import { resolveActiveSteps } from '../../lib/session.js';

const FIXED_CREATED_AT = '2024-01-01T00:00:00.000Z';

// A fixed clock so the baseline `agreedAt` stamp is deterministic; the property
// asserts nothing about its value, only the append-only / tombstone invariants.
const FIXED_NOW = () => 0;

// ─── Generators ──────────────────────────────────────────────────────────────

/**
 * A pool record: a committed step version plus a `role` saying which side(s) of
 * the conflict it belongs to. A small `logical_id` alphabet forces re-records
 * (several version records per logical step); a free `deleted` flag produces
 * tombstones, including cases where the latest version of a logical step is a
 * tombstone. `uuid`s are globally unique across the pool so "latest version per
 * `logical_id`" (max `uuid`) is unambiguous.
 *
 *   - role 'local'    → appears only in the local history
 *   - role 'incoming' → appears only in the incoming history
 *   - role 'both'     → a converged record present in both histories
 *   - role 'extra'    → an additional record the chosen state appended on top of
 *                       both histories (a strict append-only superset)
 */
const arbPoolRecord = fc.record({
  uuid: fc.uuid(),
  logical_id: fc.constantFrom('a', 'b', 'c'),
  step_number: fc.integer({ min: 0, max: 8 }),
  deleted: fc.boolean(),
  role: fc.constantFrom('local', 'incoming', 'both', 'extra'),
});

/** A pool record without a `local`/`incoming`/`both` distinction → always present. */
const arbPresentRecord = fc.record({
  uuid: fc.uuid(),
  logical_id: fc.constantFrom('a', 'b', 'c'),
  step_number: fc.integer({ min: 0, max: 8 }),
  deleted: fc.boolean(),
  role: fc.constantFrom('local', 'incoming', 'both'),
});

/** Strip the generator-only `role` field, leaving a clean step record. */
function strip({ uuid, logical_id, step_number, deleted }) {
  return { uuid, logical_id, step_number, deleted };
}

/** Build a RecordingCopy from an id and a committed step history. */
function buildRecording(recording_id, steps) {
  return {
    recording_id,
    name: `rec-${recording_id.slice(0, 8)}`,
    created_at: FIXED_CREATED_AT,
    steps,
  };
}

/** Build a single-recording ProjectCopy holding `recording`. */
function buildProject(project_id, recording) {
  return {
    project_id,
    name: `proj-${project_id.slice(0, 8)}`,
    created_at: FIXED_CREATED_AT,
    recordings: [recording],
  };
}

/** Deep, plain-prototype copy via a JSON round-trip (matches how the module stores copies). */
function jsonNormalize(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * The latest (highest-`uuid`) version record per `logical_id` in a step history.
 * This is the independent reference for "active version per `logical_id`",
 * computed exactly as `session.js` defines it (max `uuid` by string order), used
 * to verify the Active View rather than reproduce its array.
 */
function latestPerLogicalId(steps) {
  const latest = new Map();
  for (const step of steps) {
    const existing = latest.get(step.logical_id);
    if (!existing || step.uuid > existing.uuid) latest.set(step.logical_id, step);
  }
  return latest;
}

/**
 * Assert the append-only / tombstone invariants for one resolved recording
 * against its two conflicting input histories.
 */
function assertResolvedRecording(resolved, localSteps, incomingSteps) {
  // (1) APPEND-ONLY: every input step uuid survives into the resolved history.
  const present = new Set(resolved.steps.map((s) => s.uuid));
  for (const s of localSteps) {
    assert.ok(present.has(s.uuid), `local step ${s.uuid} must survive into the resolved history`);
  }
  for (const s of incomingSteps) {
    assert.ok(
      present.has(s.uuid),
      `incoming step ${s.uuid} must survive into the resolved history`,
    );
  }

  const active = resolveActiveSteps(resolved);

  // (2) AT MOST ONE ACTIVE STEP PER logical_id + every active step is live.
  const seen = new Set();
  for (const s of active) {
    assert.ok(
      !seen.has(s.logical_id),
      `logical_id ${s.logical_id} appears more than once in the Active View`,
    );
    seen.add(s.logical_id);
    assert.notEqual(s.deleted, true, 'an Active View step must never be a tombstone');
  }
  // Active View is ordered by step_number ascending.
  for (let i = 1; i < active.length; i++) {
    assert.ok(
      active[i - 1].step_number <= active[i].step_number,
      'Active View must be sorted by step_number',
    );
  }

  // (3) TOMBSTONES STAY TOMBSTONED + live latest versions surface exactly.
  const latest = latestPerLogicalId(resolved.steps);
  for (const [logical_id, record] of latest) {
    const inActive = active.find((a) => a.logical_id === logical_id);
    if (record.deleted) {
      assert.equal(
        inActive,
        undefined,
        `tombstoned logical_id ${logical_id} must be absent from the Active View`,
      );
    } else {
      assert.ok(inActive, `live logical_id ${logical_id} must surface in the Active View`);
      assert.equal(
        inActive.uuid,
        record.uuid,
        'the surfaced active version must be the latest (highest-uuid) record',
      );
    }
  }
}

// ─── success path ────────────────────────────────────────────────

describe('Resolution preserves append-only history and never resurrects tombstones', () => {
  it('resolving to an append-only superset keeps every record, yields ≤1 active step per logical_id, and keeps tombstones tombstoned', () => {
    fc.assert(
      fc.property(
        fc.record({
          project_id: fc.uuid(),
          recording_id: fc.uuid(),
          pool: fc.uniqueArray(arbPoolRecord, { selector: (s) => s.uuid, maxLength: 16 }),
        }),
        (scenario) => {
          const { project_id, recording_id, pool } = scenario;
          const unitRef = `${project_id}:${recording_id}`;

          // Conflicting histories: local = local|both, incoming = incoming|both,
          // resolved = the full append-only superset (everything, incl. extras).
          const localSteps = pool.filter((r) => r.role === 'local' || r.role === 'both').map(strip);
          const incomingSteps = pool
            .filter((r) => r.role === 'incoming' || r.role === 'both')
            .map(strip);
          const resolvedSteps = pool.map(strip);

          const localRec = buildRecording(recording_id, localSteps);
          const incomingRec = buildRecording(recording_id, incomingSteps);
          const resolvedRec = buildRecording(recording_id, resolvedSteps);
          const localProjects = [buildProject(project_id, localRec)];

          const m = jsonNormalize({ localRec, incomingRec, resolvedRec, localProjects });

          // Record the diverged Conflict retaining both histories.
          const state = createEmptySyncState();
          upsertConflict(state, unitRef, m.localRec, m.incomingRec, FIXED_NOW);

          const inputSnapshot = structuredClone(m.localProjects);

          const result = resolveConflict(state, m.localProjects, unitRef, m.resolvedRec, {
            now: FIXED_NOW,
          });

          // ── Resolution succeeds on the keep/merge path (not a deletion). ────
          assert.equal(result.ok, true, 'resolving to an append-only superset must succeed');
          assert.equal(result.kind, 'conflict');
          assert.equal(result.reason, null);
          assert.notEqual(result.removed, true, 'the keep path must not flag a removal');

          // The chosen state is applied verbatim to the affected recording.
          const proj = result.projects.find((p) => p.project_id === project_id);
          assert.ok(proj, 'the affected project must be present after resolution');
          const rec = proj.recordings.find((r) => r.recording_id === recording_id);
          assert.ok(rec, 'the affected recording must be present after resolution');
          assert.deepStrictEqual(
            rec,
            m.resolvedRec,
            'the resolved recording must equal the chosen state',
          );

          // ── The append-only / tombstone invariants. ──
          assertResolvedRecording(rec, m.localRec.steps, m.incomingRec.steps);

          // The Conflict is cleared and the input projects array is untouched.
          assert.equal(getItem(state, unitRef), null, 'a resolved Conflict must be cleared');
          assert.deepStrictEqual(
            m.localProjects,
            inputSnapshot,
            'input projects must not be mutated in place',
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  // ─── a record-dropping state is rejected (append-only guard) ────

  it('rejects a chosen state that drops a conflicting record as not-appendable, leaving the store and projects unchanged', () => {
    fc.assert(
      fc.property(
        fc.record({
          project_id: fc.uuid(),
          recording_id: fc.uuid(),
          pool: fc.uniqueArray(arbPresentRecord, {
            selector: (s) => s.uuid,
            minLength: 1,
            maxLength: 12,
          }),
          dropIndex: fc.nat(),
        }),
        (scenario) => {
          const { project_id, recording_id, pool, dropIndex } = scenario;
          const unitRef = `${project_id}:${recording_id}`;

          const localSteps = pool.filter((r) => r.role === 'local' || r.role === 'both').map(strip);
          const incomingSteps = pool
            .filter((r) => r.role === 'incoming' || r.role === 'both')
            .map(strip);

          // Drop exactly one record that exists in the conflicting histories; its
          // uuid is unique, so the resolved history is genuinely missing it.
          const dropAt = dropIndex % pool.length;
          const resolvedSteps = pool.filter((_, i) => i !== dropAt).map(strip);

          const localRec = buildRecording(recording_id, localSteps);
          const incomingRec = buildRecording(recording_id, incomingSteps);
          const resolvedRec = buildRecording(recording_id, resolvedSteps);
          const localProjects = [buildProject(project_id, localRec)];

          const m = jsonNormalize({ localRec, incomingRec, resolvedRec, localProjects });

          const state = createEmptySyncState();
          upsertConflict(state, unitRef, m.localRec, m.incomingRec, FIXED_NOW);
          const stateBefore = structuredClone(state);

          const result = resolveConflict(state, m.localProjects, unitRef, m.resolvedRec, {
            now: FIXED_NOW,
          });

          // The dropped record would lose a version → rejected, nothing changed.
          assert.equal(result.ok, false, 'dropping a conflicting record must be rejected');
          assert.equal(result.kind, 'conflict');
          assert.equal(result.reason, 'not-appendable');
          assert.equal(
            result.projects,
            m.localProjects,
            'projects must be returned unchanged (same ref)',
          );

          // The Conflict is left pending and the store is byte-identical.
          const item = getItem(state, unitRef);
          assert.ok(item && item.kind === 'conflict', 'the Conflict must remain pending');
          assert.deepStrictEqual(state, stateBefore, 'the store must be left entirely unchanged');
          assert.equal(
            getBaseline(state, project_id),
            null,
            'no baseline must be advanced on a rejected resolution',
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  // ─── Regression examples ──────────────────────────────────────────────────

  it('keeps a step tombstoned in the chosen state out of the Active View (regression example)', () => {
    // logical 'a': created (u1), re-recorded (u2), then tombstoned (u3) — latest is the tombstone.
    // logical 'b': created (u4) and live.
    const localRec = {
      recording_id: 'rec-1',
      name: 'Local',
      created_at: FIXED_CREATED_AT,
      steps: [{ uuid: 'u1', logical_id: 'a', step_number: 0, deleted: false }],
    };
    const incomingRec = {
      recording_id: 'rec-1',
      name: 'Incoming',
      created_at: FIXED_CREATED_AT,
      steps: [
        { uuid: 'u2', logical_id: 'a', step_number: 0, deleted: false },
        { uuid: 'u3', logical_id: 'a', step_number: 0, deleted: true },
        { uuid: 'u4', logical_id: 'b', step_number: 1, deleted: false },
      ],
    };
    // The user's chosen append-only superset: all four records retained.
    const resolvedRec = {
      recording_id: 'rec-1',
      name: 'Resolved',
      created_at: FIXED_CREATED_AT,
      steps: [
        { uuid: 'u1', logical_id: 'a', step_number: 0, deleted: false },
        { uuid: 'u2', logical_id: 'a', step_number: 0, deleted: false },
        { uuid: 'u3', logical_id: 'a', step_number: 0, deleted: true },
        { uuid: 'u4', logical_id: 'b', step_number: 1, deleted: false },
      ],
    };

    const project = {
      project_id: 'proj-1',
      name: 'P',
      created_at: FIXED_CREATED_AT,
      recordings: [localRec],
    };
    const state = createEmptySyncState();
    upsertConflict(state, 'proj-1:rec-1', localRec, incomingRec, FIXED_NOW);

    const result = resolveConflict(state, [project], 'proj-1:rec-1', resolvedRec, {
      now: FIXED_NOW,
    });

    assert.equal(result.ok, true);
    const rec = result.projects[0].recordings.find((r) => r.recording_id === 'rec-1');
    // All input records survive (append-only).
    assert.deepStrictEqual(rec.steps.map((s) => s.uuid).sort(), ['u1', 'u2', 'u3', 'u4']);
    const active = resolveActiveSteps(rec);
    // The tombstoned step 'a' is NOT resurrected; only the live 'b' surfaces.
    assert.deepStrictEqual(
      active.map((s) => s.logical_id),
      ['b'],
    );
    assert.equal(active[0].uuid, 'u4');
    assertResolvedRecording(rec, localRec.steps, incomingRec.steps);
  });

  it('a project-level keep takes the chosen name and leaves each recording as this device holds it (regression example)', () => {
    // Recording r1: latest version of 'a' is a tombstone → must not surface.
    // Recording r2: a simple live step.
    const localProject = {
      project_id: 'proj-2',
      name: 'Local',
      created_at: FIXED_CREATED_AT,
      recordings: [
        {
          recording_id: 'r1',
          name: 'R1',
          created_at: FIXED_CREATED_AT,
          steps: [{ uuid: 'a1', logical_id: 'a', step_number: 0, deleted: false }],
        },
        {
          recording_id: 'r2',
          name: 'R2',
          created_at: FIXED_CREATED_AT,
          steps: [{ uuid: 'b1', logical_id: 'x', step_number: 0, deleted: false }],
        },
      ],
    };
    const incomingProject = {
      project_id: 'proj-2',
      name: 'Incoming',
      created_at: FIXED_CREATED_AT,
      recordings: [
        {
          recording_id: 'r1',
          name: 'R1',
          created_at: FIXED_CREATED_AT,
          steps: [{ uuid: 'a2', logical_id: 'a', step_number: 0, deleted: true }],
        },
        {
          recording_id: 'r2',
          name: 'R2',
          created_at: FIXED_CREATED_AT,
          steps: [{ uuid: 'b2', logical_id: 'x', step_number: 0, deleted: false }],
        },
      ],
    };
    // Chosen append-only superset across both recordings.
    const resolvedProject = {
      project_id: 'proj-2',
      name: 'Resolved',
      created_at: FIXED_CREATED_AT,
      recordings: [
        {
          recording_id: 'r1',
          name: 'R1',
          created_at: FIXED_CREATED_AT,
          steps: [
            { uuid: 'a1', logical_id: 'a', step_number: 0, deleted: false },
            { uuid: 'a2', logical_id: 'a', step_number: 0, deleted: true },
          ],
        },
        {
          recording_id: 'r2',
          name: 'R2',
          created_at: FIXED_CREATED_AT,
          steps: [
            { uuid: 'b1', logical_id: 'x', step_number: 0, deleted: false },
            { uuid: 'b2', logical_id: 'x', step_number: 0, deleted: false },
          ],
        },
      ],
    };

    const state = createEmptySyncState();
    upsertConflict(state, 'proj-2', localProject, incomingProject, FIXED_NOW);

    const result = resolveConflict(state, [localProject], 'proj-2', resolvedProject, {
      now: FIXED_NOW,
    });

    // A project-level Conflict is on the project's own name and metadata: the
    // kept version's name is adopted, and each recording keeps its history and
    // tombstones as this device holds them, a unit of its own (SP-16).
    assert.equal(result.ok, true);
    const proj = result.projects.find((p) => p.project_id === 'proj-2');
    assert.equal(proj.name, 'Resolved');
    assert.deepStrictEqual(proj.recordings, localProject.recordings);

    assert.equal(getItem(state, 'proj-2'), null);
  });
});

// ─── A step record held with different content ───────────────────────────────
// SP-16: a keep-a-side resolution holds every step record of both sides with its
// identity and its content, and nothing beside them under those identities. One
// identity cannot hold two contents, so where the two sides hold a record with
// different content, the chosen side's version is adopted only once the person
// confirmed discarding the other version of every one of those records, on the
// conflict as it was shown to them.

describe('a step record held with different content (sync protocol SP-16)', () => {
  const U = '018f0000-0000-7000-8000-000000000001';
  const V = '018f0000-0000-7000-8000-000000000002';
  const ADDED = '018f0000-0000-7000-8000-000000000003';
  const step = (uuid, logical_id, narration) => ({
    uuid,
    logical_id,
    step_number: 1,
    deleted: false,
    narration,
  });
  const recording = (steps, recording_id = 'r') => ({
    recording_id,
    name: `R-${recording_id}`,
    created_at: FIXED_CREATED_AT,
    steps,
  });
  const local = recording([step(U, 'a', 'mine'), step(ADDED, 'c', 'local add')]);
  const incoming = recording([step(U, 'a', 'other')]);
  let n = 0;
  const freshId = () => `018f0000-0000-7000-8000-0000000001${String(n++).padStart(2, '0')}`;
  const conflictState = (l = local, i = incoming) => {
    const state = createEmptySyncState();
    upsertConflict(state, 'p:r', l, i, FIXED_NOW);
    return state;
  };
  const resolve = (state, resolved, options = {}, l = local) =>
    resolveConflict(state, [buildProject('p', l)], 'p:r', resolved, {
      now: FIXED_NOW,
      ...options,
    });
  const confirmed = (keep, uuids = [U]) => ({ keep, discardOtherVersions: uuids });

  // Regression: no issue. Keeping a side dropped the other side's version of a
  // step record the two sides held with different content, with nothing asked.
  it('regression_noissue_a_keep_that_drops_a_step_version_waits_for_the_persons_confirmation', () => {
    const state = conflictState();
    const before = structuredClone(state);
    const resolved = buildResolvedState({ recording_id: 'r', local, incoming }, 'local', {
      newUuid: freshId,
    });

    const result = resolve(state, resolved);

    assert.equal(result.ok, false, 'not adopted without the confirmation');
    assert.equal(result.reason, 'needs-confirmation');
    assert.deepEqual(result.discards, [U], 'the record whose other version would go');
    assert.deepEqual(state, before, 'the store is unchanged');
    assert.equal(resolve(state, resolved, confirmed('local')).ok, true);
  });

  // Regression: no issue. A confirmation counted for whatever the stored
  // conflict held when the keep was carried out, so a conflict refreshed while
  // the question was open discarded a step version nobody was asked about.
  it('regression_noissue_a_confirmation_covers_only_the_step_records_it_names', () => {
    const l = recording([step(U, 'a', 'mine'), step(V, 'b', 'mine too')]);
    const i = recording([step(U, 'a', 'other'), step(V, 'b', 'other too')]);
    const state = conflictState(l, i);
    const before = structuredClone(state);
    const resolved = buildResolvedState({ recording_id: 'r', local: l, incoming: i }, 'local', {
      newUuid: freshId,
    });

    for (const uuids of [[U], [U, V, ADDED]]) {
      const result = resolve(state, resolved, confirmed('local', uuids), l);
      assert.equal(result.ok, false, `not adopted: ${uuids.length} named`);
      assert.equal(result.reason, 'needs-confirmation');
      assert.deepEqual(result.discards, [U, V]);
      assert.deepEqual(state, before, 'the store is unchanged');
    }
    assert.equal(resolve(state, resolved, confirmed('local', [V, U]), l).ok, true);
  });

  // Regression: no issue. A keep was carried out on the conflict as it stood
  // when the decision arrived, so a sync that refreshed it while the question
  // was open turned a keep into a deletion, or adopted content nobody was shown.
  it('regression_noissue_a_keep_is_carried_out_only_on_the_conflict_as_shown', () => {
    const shown = shownConflictDigest({ unitRef: 'p:r', local, incoming });
    const refreshed = [
      ['the kept side became a deletion', null, DELETE_RESOLUTION],
      ['other content under the confirmed record', recording([step(U, 'a', 'other again')]), null],
      [
        'a new step on the kept side',
        recording([step(U, 'a', 'other'), step(V, 'b', 'new')]),
        null,
      ],
    ];
    for (const [what, nowIncoming, given] of refreshed) {
      const state = conflictState(local, nowIncoming);
      const before = structuredClone(state);
      const resolved =
        given ??
        buildResolvedState({ recording_id: 'r', local, incoming: nowIncoming }, 'incoming');
      const result = resolve(state, resolved, { ...confirmed('incoming'), shown });
      assert.equal(result.ok, false, what);
      assert.equal(result.reason, 'stale', what);
      assert.deepEqual(state, before, `${what}: the store is unchanged`);
    }
    const asShown = buildResolvedState({ recording_id: 'r', local, incoming }, 'incoming');
    assert.equal(resolve(conflictState(), asShown, { ...confirmed('incoming'), shown }).ok, true);
  });

  it('a confirmation that names no records, or names no chosen side, is asked again', () => {
    const resolved = buildResolvedState({ recording_id: 'r', local, incoming }, 'local', {
      newUuid: freshId,
    });
    for (const options of [
      { discardOtherVersions: true },
      { keep: 'local', discardOtherVersions: true },
      { discardOtherVersions: [U] },
      { keep: 'neither', discardOtherVersions: [U] },
    ]) {
      const result = resolve(conflictState(), resolved, options);
      assert.equal(result.reason, 'needs-confirmation', JSON.stringify(options));
    }
  });

  const builders = {
    'the shared builder both platforms use': (side, l = local, i = incoming) =>
      buildResolvedState(
        { recording_id: Array.isArray(l?.steps ?? i?.steps) ? 'r' : null, local: l, incoming: i },
        side,
        { newUuid: freshId },
      ),
  };
  for (const [builder, build] of Object.entries(builders)) {
    for (const side of ['local', 'incoming']) {
      it(`${builder}, keeping the ${side} side once confirmed, holds and shows that side's version`, () => {
        const chosen = side === 'local' ? 'mine' : 'other';
        const resolved = build(side);
        assert.deepEqual(
          resolved.steps.filter((s) => s.uuid === U).map((s) => s.narration),
          [chosen],
          "the record holds the chosen side's version",
        );
        const view = resolveActiveSteps(resolved).find((s) => s.logical_id === 'a');
        assert.equal(view.narration, chosen, "the chosen side's version is shown");
        assert.equal(resolve(conflictState(), resolved, confirmed(side)).ok, true);
      });
    }

    it(`${builder}: a record one copy holds twice, alike on both sides, keeps both records and asks nothing`, () => {
      const twice = recording([step(U, 'a', 'x'), step(U, 'b', 'y'), step(ADDED, 'c', 'add')]);
      const same = recording([step(U, 'a', 'x'), step(U, 'b', 'y')]);
      for (const side of ['local', 'incoming']) {
        const resolved = build(side, twice, same);
        const result = resolve(conflictState(twice, same), resolved, { keep: side }, twice);
        assert.equal(result.ok, true, `${side}: ${result.reason}`);
        const steps = result.projects[0].recordings[0].steps;
        assert.deepEqual(
          steps
            .filter((s) => s.uuid === U)
            .map((s) => s.narration)
            .sort(),
          ['x', 'y'],
          `${side}: both records are held`,
        );
        assert.ok(
          resolveActiveSteps({ steps }).some((s) => s.logical_id === 'b'),
          `${side}: no step is lost`,
        );
      }
    });

    it(`${builder}: keeping the surviving copy of a delete-vs-change conflict that holds a record twice keeps both and asks nothing`, () => {
      const twice = recording([step(U, 'a', 'x'), step(U, 'b', 'y')]);
      const resolved = buildResolvedState(
        { recording_id: 'r', local: twice, incoming: null },
        'local',
      );
      const state = createEmptySyncState();
      upsertConflict(state, 'p:r', twice, null, FIXED_NOW);
      const result = resolve(state, resolved, { keep: 'local' }, twice);
      assert.equal(result.ok, true, result.reason);
      assert.deepEqual(
        result.projects[0].recordings[0].steps.map((s) => s.narration),
        ['x', 'y'],
      );
    });
  }

  for (const [what, held] of [
    ["neither side's version", [step(U, 'a', 'neither')]],
    ["only the other side's version", [step(U, 'a', 'other')]],
    ['both versions', [step(U, 'a', 'mine'), step(U, 'a', 'other')]],
    ['an extra copy from neither side', [step(U, 'a', 'mine'), step(U, 'a', 'neither')]],
  ]) {
    it(`with the confirmation, rejects a state holding that record with ${what}`, () => {
      const resolved = recording([...held, step(ADDED, 'c', 'local add')]);
      const result = resolve(conflictState(), resolved, confirmed('local'));
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'not-appendable');
    });
  }

  it('with the confirmation, still rejects a state that drops a record the sides hold alike', () => {
    const resolved = recording([step(U, 'a', 'mine')]);
    const result = resolve(conflictState(), resolved, confirmed('local'));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'not-appendable');
  });

  it('a state that changes a record the sides hold alike, or holds a changed copy beside it, is rejected', () => {
    const alike = recording([step(U, 'a', 'mine')]);
    for (const held of [
      [step(U, 'a', 'changed')],
      [step(U, 'a', 'mine'), step(U, 'a', 'changed')],
    ]) {
      const resolved = recording([...held, step(ADDED, 'c', 'local add')]);
      const result = resolve(conflictState(local, alike), resolved, { keep: 'local' });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'not-appendable');
    }
  });
});
