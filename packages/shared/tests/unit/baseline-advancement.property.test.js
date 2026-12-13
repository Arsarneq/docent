/**
 * baseline-advancement.property.test.js — Property test for the Sync_Baseline
 * advancement rules.
 *
 * The Sync_Baseline is the last *mutually agreed* state per project — a state
 * confirmed common to BOTH the local side and the Sync_Server, never merely the
 * state this client last pushed. A push is NOT confirmation of agreement:
 * a concurrent client may overwrite the pushed state before this client observes
 * it, so the baseline must never advance just because a project was pushed.
 * It advances ONLY when:
 *   - a pull confirms the incoming version equals the local version
 *     (`already-converged`), repairing a stale or absent baseline to that
 *     confirmed-agreed state; or
 *   - a brand-new unit is auto-added; or
 *   - a `changed-incoming` recording is auto-applied as a true fast-forward
 *     because Auto-Accept-Updates is ON and the incoming version is an
 *     append-only superset of the baseline; or
 *   - an incoming change is adopted through Review-and-Accept or
 *     Conflict_Resolution, in which case it advances PER-UNIT to the
 *     **resolved-against incoming version** — the incoming version the user
 *     resolved against — NOT to the adopted local-or-merged state.
 * And when a pull-confirmation applies to a project, the baseline is set to the
 * pull-confirmed agreed state, overwriting any prior recorded baseline.
 *
 * It NEVER advances on push, for a `changed-local-outgoing` unit, or on a
 * decline:
 *   - a unit pushed (a `local-only-new` project, or a `changed-local-outgoing`
 *     recording whose local side moved while the server stayed at baseline) is
 *     sent on the wire but its baseline is left exactly where it was — the
 *     headline guarantee that a push alone never advances the baseline; the baseline advances only once a LATER pull confirms incoming ==
 *     local;
 *   - a unit deferred to Review or Conflict leaves the baseline unchanged;
 * and
 *   - declining a Review keeps local and advances NO baseline.
 *
 * This file pins those rules over a large input space, in three parts.
 *
 * **Part A — a whole sync cycle (with Auto-Accept-Updates ON).** For ANY mix of
 * projects across eight categories, after one `sync()` cycle (pull, reconcile,
 * then push):
 *   - `local-only-new` (present locally, absent on the server, no baseline) is
 *     PUSHED yet gets NO baseline — a push alone never advances it;
 *   - `converged` / `converged-stale-baseline` (local equals incoming) advance
 *     the baseline to the pull-confirmed agreed state, repairing/overwriting any
 *     stale recorded baseline;
 *   - `brand-new-incoming` (absent locally, present on the server, no baseline)
 *     advances the baseline to the auto-added state;
 *   - `changed-local-outgoing` (local moved, server still at baseline) is PUSHED
 *     but the baseline is left UNCHANGED — a routine outgoing push never advances
 *     it;
 *   - `changed-incoming-fast-forward` (local unchanged, incoming an append-only
 *     superset of the baseline) is auto-applied and the baseline advances PER-UNIT
 *     to that incoming version;
 *   - `changed-incoming-review` (local unchanged, incoming NOT a fast-forward) and
 *     `diverged` (both sides moved) are deferred (Review / Conflict) but leave the
 *     baseline UNCHANGED — a push plus a deferral never advances it.
 *
 * **Part B — adoption (outside a cycle) advances to the resolved-against
 * incoming version.** For ANY PENDING Review item or Conflict, at either unit
 * level — one recording, or the project's own name and metadata — accepting the
 * review (`acceptReview`) or resolving the conflict (`resolveConflict`, keeping
 * or merging a version, or accepting the deletion) advances the baseline
 * PER-UNIT to the **resolved-against incoming version**: a recording's own
 * entry with its siblings' entries untouched; for the project's own unit the
 * agreement on its own fields alone when a review is accepted, every recording
 * entry untouched, or the whole project baseline when a conflict is resolved.
 * For an accept that equals the adopted state, but for a resolution it is the
 * incoming version, NOT the state the user adopted. Adoption does so with NO
 * sync transport at all (no push/pull). Beside the property, the accepted
 * deletion reviews are pinned at both grains: a project-level one leaves no
 * project baseline, and a recording-level one removes that recording's entry
 * with its siblings' entries untouched.
 *
 * **Part C — declining (outside a cycle) advances NOTHING.** Declining a Review
 * keeps the local version and leaves the baseline exactly where it was — absent
 * if there was none, unchanged if one existed — and touches no network.
 *
 * `fetch` is mocked exactly as in `sync-client.test.js` / the sibling property
 * tests (`makeResponse`-style stubs dispatched per project_id), PUT bodies are
 * logged to prove a project was pushed, an in-memory `SyncStore` captures the
 * saved `SyncState`, and a permissive `LiveState` lets the cycle run. Parts B and
 * C install a `fetch` that records whether it was called, to prove adoption and
 * decline never touch the network.
 *
 * Uses the Node.js built-in test runner + fast-check (fast-check v4:
 * `fc.uuid({ version: 7 })` supplies ids that pass the manifest's UUIDv7 guard).
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

// Baseline advances only on confirmed agreement or adoption, never on push

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';

import { sync } from '../../sync-client.js';
import {
  acceptReview,
  declineReview,
  resolveConflict,
  DISMISSED_DELETION_DIGEST,
} from '../../conflict-resolution.js';
import {
  createEmptySyncState,
  setSettings,
  upsertReview,
  upsertConflict,
  getItem,
  recordDismissedIncoming,
} from '../../sync-store.js';
import { advanceBaseline, getBaseline, getRecordingBaselineDigest } from '../../sync-baseline.js';
import { digestProject, digestProjectMetadata, digestRecording } from '../../sync-digest.js';
import { stampFromSchema } from '../../lib/format-stamp.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const SERVER = 'https://srv.test';
const FIXED_CREATED_AT = '2026-01-01T00:00:00.000Z';
// A fixed clock so the baseline `agreedAt` stamp is deterministic; nothing here
// asserts on its value — only that the baseline did (or did not) advance.
const FIXED_NOW = () => 0;

// The stamp this client expects — derived from the same schema sync() uses, so
// every server payload below carries a compatible stamp and is accepted.
const LOCAL_STAMP = stampFromSchema(STUB_SCHEMA);

// ─── fetch double (mirrors sync-client.test.js) ──────────────────────────────

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Creates a Response-like object. */
function makeResponse(status, body = null) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

/**
 * Installs a mock `fetch` that logs PUT (push) target URLs and serves a
 * controllable manifest plus per-project payloads keyed by project_id:
 *   - PUT (push)        → 200, URL recorded in `putLog`.
 *   - GET /projects     → the manifest array.
 *   - GET /projects/:id → the project's payload, or 404 when absent.
 *
 * @param {{project_id: string, name: string}[]} manifest
 * @param {Map<string, object>} payloadById
 * @param {string[]} putLog - mutated: each pushed URL is appended in push order
 */
function installMockFetch(manifest, payloadById, putLog) {
  globalThis.fetch = async (url, options) => {
    const method = (options && options.method) || 'GET';
    if (method === 'PUT') {
      putLog.push(url);
      return makeResponse(200, { ok: true });
    }
    if (url.endsWith('/projects')) return makeResponse(200, manifest);
    const id = decodeURIComponent(url.split('/').pop());
    const payload = payloadById.get(id);
    if (!payload) return makeResponse(404);
    return makeResponse(200, payload);
  };
}

// ─── adapters (SyncStore + LiveState) ─────────────────────────────────────────

/**
 * In-memory {@link SyncStore} seeded with `initialState`; captures the last
 * saved {@link SyncState} so baselines can be inspected after the cycle.
 *
 * @param {import('../../sync-types.js').SyncState} initialState
 */
function makeStore(initialState) {
  let saved = initialState;
  return {
    async load() {
      return saved;
    },
    async save(state) {
      saved = state;
    },
    getState() {
      return saved;
    },
  };
}

/** Permissive {@link LiveState}: capture inactive, nothing locked, nothing pending. */
function makeLiveState(locked = [], pending = []) {
  return {
    isCaptureActive: () => false,
    getLockedRecordingIds: () => new Set(locked),
    recordingsWithPendingActions: () => new Set(pending),
  };
}

// ─── content builders (allowlisted Unit shapes) ───────────────────────────────

/** A recording copy; the `marker` flows into the name so distinct markers ⇒ distinct digests. */
function recOf(recording_id, marker, steps) {
  return { recording_id, name: `rec-${marker}`, created_at: FIXED_CREATED_AT, steps };
}

/** A project copy. `nameMarker` lets a stale baseline differ in project identity too. */
function projOf(project_id, recordings, nameMarker = '') {
  return {
    project_id,
    name: `proj-${project_id}${nameMarker}`,
    created_at: FIXED_CREATED_AT,
    recordings,
  };
}

/** Wrap a project copy in the Full_Project_Payload shape the server stores. */
function buildPayload(project) {
  return {
    docent_format: { ...LOCAL_STAMP },
    project: { project_id: project.project_id, name: project.name, created_at: project.created_at },
    recordings: project.recordings.map((r) => ({
      recording_id: r.recording_id,
      name: r.name,
      created_at: r.created_at,
      steps: r.steps,
    })),
  };
}

/** Find a project by id in a projects array. */
function findProject(projects, project_id) {
  return projects.find((p) => p && p.project_id === project_id);
}

/** Find a recording by id within a project. */
function findRecording(project, recording_id) {
  return (project?.recordings ?? []).find((r) => r && r.recording_id === recording_id) ?? null;
}

/**
 * Deep, plain-prototype copy via a JSON round-trip. fast-check builds records
 * with a null prototype; the modules under test store recoverable copies via a
 * JSON round-trip (plain prototype), and `deepStrictEqual` is prototype-sensitive
 * — so normalizing generated step arrays here keeps the comparison about VALUES
 * rather than prototype artifacts, matching how the copies are actually stored.
 */
function jsonNormalize(value) {
  return JSON.parse(JSON.stringify(value));
}

// ─── generators ──────────────────────────────────────────────────────────────

const arbId = fc.uuid({ version: 7 });

/** A committed step record (append-only version entry). */
const arbStep = fc.record({
  uuid: arbId,
  logical_id: fc.constantFrom('a', 'b', 'c'),
  step_number: fc.integer({ min: 0, max: 10 }),
  deleted: fc.boolean(),
});

const arbSteps = fc.array(arbStep, { maxLength: 4 });

const arbCategory = fc.constantFrom(
  'local-only-new',
  'converged',
  'converged-stale-baseline',
  'brand-new-incoming',
  'changed-local-outgoing',
  'changed-incoming-fast-forward',
  'changed-incoming-review',
  'diverged',
);

/**
 * One project's spec: unique ids, a category, and the step content it carries.
 * The fast-forward "extra" step and the non-fast-forward "sentinel" step use
 * deterministic literal uuids (see `materialize`) that can never collide with a
 * generated UUIDv7, so those step-history classifications stay deterministic.
 */
const arbProjectSpec = fc.record({
  project_id: arbId,
  recording_id: arbId,
  category: arbCategory,
  steps: arbSteps,
});

/** A scenario: 1..8 projects with unique ids and a mix of categories. */
const arbScenario = fc.uniqueArray(arbProjectSpec, {
  selector: (s) => s.project_id,
  minLength: 1,
  maxLength: 8,
});

/**
 * Materialize a scenario into the concrete sync inputs (local projects, server
 * manifest + payloads, seeded SyncState) plus an independently-computed
 * expectation per project describing how its baseline must (or must not) move.
 *
 * Auto-Accept-Updates is seeded ON for the cycle so the fast-forward category
 * auto-applies; the setting affects ONLY the two `changed-incoming` cases
 * (a fast-forward auto-applies, a non-fast-forward still defers to Review) and never any other category.
 *
 * Project metadata is held identical across local/incoming/baseline for the
 * present-on-both-sides categories (only the recording markers/steps differ), so
 * the project-metadata sub-unit converges and the recording alone drives the
 * classification.
 */
function materialize(specs) {
  const localProjects = [];
  const manifest = [];
  const payloadById = new Map();
  const seedState = createEmptySyncState();
  // Auto-Accept-Updates ON so a fast-forward `changed-incoming` auto-applies and
  // advances the baseline per-unit. Persisted client-locally.
  setSettings(seedState, { autoAcceptUpdates: true });
  const expectations = [];

  for (const { project_id, recording_id, category, steps } of specs) {
    const onServer = (project) => {
      manifest.push({ project_id, name: project.name });
      payloadById.set(project_id, buildPayload(project));
    };

    switch (category) {
      case 'local-only-new': {
        // Present locally, absent on the server, no baseline → pushed, but a
        // push must NOT create a baseline.
        const local = projOf(project_id, [recOf(recording_id, 'base', steps)]);
        localProjects.push(local);
        expectations.push({ project_id, recording_id, category, pushed: true, baseline: 'absent' });
        break;
      }

      case 'converged': {
        // Local equals incoming → pull confirms agreement → advance to it.
        // The assembled payload equals the server, so the project is skipped.
        const local = projOf(project_id, [recOf(recording_id, 'base', steps)]);
        localProjects.push(local);
        onServer(local);
        expectations.push({
          project_id,
          recording_id,
          category,
          pushed: false,
          baseline: 'advance',
          expectedDigest: digestProject(local),
        });
        break;
      }

      case 'converged-stale-baseline': {
        // Local equals incoming, but a STALE baseline is on record → the pull
        // confirmation must repair/overwrite it to the agreed state.
        // The wire payload equals the server, so the project is skipped.
        const local = projOf(project_id, [recOf(recording_id, 'base', steps)]);
        const stale = projOf(project_id, [recOf(recording_id, 'STALE', steps)], '-stale');
        localProjects.push(local);
        onServer(local);
        advanceBaseline(seedState, project_id, stale, FIXED_NOW);
        expectations.push({
          project_id,
          recording_id,
          category,
          pushed: false,
          baseline: 'advance',
          expectedDigest: digestProject(local),
          forbiddenDigests: [digestProject(stale)],
        });
        break;
      }

      case 'brand-new-incoming': {
        // Absent locally, present on the server, no baseline → auto-add and
        // record it in the baseline. Not local ⇒ not pushed.
        const incoming = projOf(project_id, [recOf(recording_id, 'base', steps)]);
        onServer(incoming);
        expectations.push({
          project_id,
          recording_id,
          category,
          pushed: false,
          baseline: 'advance',
          expectedDigest: digestProject(incoming),
        });
        break;
      }

      case 'changed-local-outgoing': {
        // Local moved since the baseline while the server is STILL at the agreed
        // baseline (incoming == baseline) → a routine outgoing change: pushed
        // automatically, but the baseline is NOT advanced on the push. The
        // baseline stays exactly at the prior agreed state.
        const baseline = projOf(project_id, [recOf(recording_id, 'base', steps)]);
        const local = projOf(project_id, [recOf(recording_id, 'loc', steps)]);
        const incoming = projOf(project_id, [recOf(recording_id, 'base', steps)]); // == baseline
        localProjects.push(local);
        onServer(incoming);
        advanceBaseline(seedState, project_id, baseline, FIXED_NOW);
        expectations.push({
          project_id,
          recording_id,
          category,
          pushed: true,
          baseline: 'unchanged',
          expectedDigest: digestProject(baseline),
          forbiddenDigests: [digestProject(local)],
        });
        break;
      }

      case 'changed-incoming-fast-forward': {
        // Local unchanged since baseline; incoming is an APPEND-ONLY SUPERSET of
        // the baseline (a true fast-forward). With Auto-Accept-Updates ON it is
        // auto-applied and the baseline advances PER-UNIT to the incoming version.
        // The appended step uses a literal uuid that can never collide
        // with a generated UUIDv7, so the superset relation is deterministic.
        const extraStep = {
          uuid: '__ff_extra__',
          logical_id: 'z',
          step_number: 99,
          deleted: false,
        };
        const baselineRec = recOf(recording_id, 'ff', steps);
        const local = projOf(project_id, [recOf(recording_id, 'ff', steps)]); // == baseline rec
        const incomingRec = recOf(recording_id, 'ff', [...steps, extraStep]); // superset
        const incoming = projOf(project_id, [incomingRec]);
        const baseline = projOf(project_id, [baselineRec]);
        localProjects.push(local);
        onServer(incoming);
        advanceBaseline(seedState, project_id, baseline, FIXED_NOW);
        // Per-unit advance: the agreed project with ONLY this recording's entry
        // replaced by the resolved-against (incoming) version.
        const advanced = projOf(project_id, [incomingRec]);
        expectations.push({
          project_id,
          recording_id,
          category,
          // After the auto-apply the merged local recording EQUALS the incoming
          // (server) version, so the wire payload equals the server and the
          // project is skipped.
          pushed: false,
          baseline: 'advance',
          expectedDigest: digestProject(advanced),
          expectedRecordingDigest: digestRecording(incomingRec),
          forbiddenDigests: [digestProject(baseline)],
        });
        break;
      }

      case 'changed-incoming-review': {
        // Local unchanged since baseline; incoming differs but is NOT a
        // fast-forward (it DROPS the baseline's sentinel step), so even with
        // Auto-Accept-Updates ON it is held for Review and the baseline is left
        // UNCHANGED. The sentinel uses a literal uuid that can never
        // collide with a generated UUIDv7, guaranteeing the non-superset.
        const sentinel = { uuid: '__sentinel__', logical_id: 'z', step_number: 99, deleted: false };
        const baselineRec = recOf(recording_id, 'ci', [...steps, sentinel]);
        const local = projOf(project_id, [recOf(recording_id, 'ci', [...steps, sentinel])]); // == baseline
        const incomingRec = recOf(recording_id, 'ci-inc', [...steps]); // drops sentinel ⇒ not FF
        const incoming = projOf(project_id, [incomingRec]);
        const baseline = projOf(project_id, [baselineRec]);
        localProjects.push(local);
        onServer(incoming);
        advanceBaseline(seedState, project_id, baseline, FIXED_NOW);
        expectations.push({
          project_id,
          recording_id,
          category,
          // The deferred recording re-sends the agreed-or-pulled (server) version
          // and local metadata converges, so the wire payload equals the server:
          // the project is skipped.
          pushed: false,
          baseline: 'unchanged',
          expectedDigest: digestProject(baseline),
          forbiddenDigests: [digestProject(incoming)],
          defer: 'review',
        });
        break;
      }

      case 'diverged': {
        // Both sides moved from a common baseline → Conflict, baseline left
        // UNCHANGED (including the concurrent-push case). No setting
        // auto-resolves a divergence.
        const baseline = projOf(project_id, [recOf(recording_id, 'base', steps)]);
        const local = projOf(project_id, [recOf(recording_id, 'loc', steps)]);
        const incoming = projOf(project_id, [recOf(recording_id, 'inc', steps)]);
        localProjects.push(local);
        onServer(incoming);
        advanceBaseline(seedState, project_id, baseline, FIXED_NOW);
        expectations.push({
          project_id,
          recording_id,
          category,
          // The diverged recording re-sends the agreed-or-pulled (server) version
          // and local metadata converges, so the wire payload equals the server:
          // the project is skipped.
          pushed: false,
          baseline: 'unchanged',
          expectedDigest: digestProject(baseline),
          forbiddenDigests: [digestProject(local), digestProject(incoming)],
          defer: 'conflict',
        });
        break;
      }

      default:
        break;
    }
  }

  return { localProjects, manifest, payloadById, seedState, expectations };
}

// ─── Part A: a sync cycle ─────────────────────────────────────────

describe('Baseline advances only on confirmed agreement or adoption, never on push', () => {
  it('a sync cycle advances the baseline only for confirmed agreement, brand-new auto-add, or a fast-forward auto-apply — never merely on push or for a changed-local-outgoing unit', async () => {
    await fc.assert(
      fc.asyncProperty(arbScenario, async (specs) => {
        const { localProjects, manifest, payloadById, seedState, expectations } =
          materialize(specs);

        const putLog = [];
        installMockFetch(manifest, payloadById, putLog);
        const store = makeStore(seedState);

        const { result } = await sync(
          SERVER,
          null,
          localProjects,
          STUB_SCHEMA,
          () => true,
          store,
          makeLiveState(),
        );

        // The cycle ran to completion (no live-work gate, no auth failure).
        assert.equal(result.halted, false, 'a clean cycle never halts');
        assert.equal(result.haltReason, null);

        const state = store.getState();
        const reviewSet = new Set(result.review);
        const conflictSet = new Set(result.conflicts);

        for (const exp of expectations) {
          const { project_id, recording_id } = exp;
          const recordingRef = `${project_id}:${recording_id}`;
          const baseline = getBaseline(state, project_id);

          // A project is pushed IFF its assembled payload differs from the
          // server's agreed-or-pulled state. With one recording per
          // project here, that is exactly `local-only-new` (no server
          // counterpart) and `changed-local-outgoing` (local moved, server at
          // baseline); a converged, auto-applied-fast-forward, deferred
          // (Review/Conflict), or brand-new-remote project re-sends only the
          // server's own bytes and is skipped. Wherever the baseline did NOT
          // advance below for a PUSHED project, it is despite the push.
          const wasPushed = putLog.includes(`${SERVER}/projects/${encodeURIComponent(project_id)}`);
          assert.equal(
            wasPushed,
            exp.pushed,
            `${exp.category} project ${project_id} push expectation`,
          );

          switch (exp.baseline) {
            case 'absent': {
              // Pushed a brand-new local project ⇒ NO baseline is created on
              // push; it can only gain one from a later confirmed pull.
              assert.equal(
                baseline,
                null,
                `push alone must not create a baseline for ${exp.category} ${project_id}`,
              );
              break;
            }

            case 'advance': {
              // Confirmed agreement, brand-new auto-add, or a fast-forward
              // auto-apply ⇒ baseline advanced to the agreed/added/incoming
              // state, with a recoverable copy retained.
              assert.ok(baseline, `${exp.category} ${project_id} must have a baseline`);
              assert.equal(
                baseline.digest,
                exp.expectedDigest,
                `${exp.category} ${project_id} baseline must equal the agreed/advanced state`,
              );
              assert.ok(baseline.agreedState, 'baseline must retain a recoverable agreed copy');
              assert.equal(
                digestProject(baseline.agreedState),
                exp.expectedDigest,
                'retained agreedState must match the recorded digest',
              );
              // For a fast-forward auto-apply, the per-unit recording baseline
              // entry equals the resolved-against incoming version.
              if (exp.expectedRecordingDigest) {
                assert.equal(
                  getRecordingBaselineDigest(baseline, recording_id),
                  exp.expectedRecordingDigest,
                  `${exp.category} ${project_id} recording baseline entry must equal the incoming version`,
                );
              }
              for (const forbidden of exp.forbiddenDigests ?? []) {
                assert.notEqual(
                  baseline.digest,
                  forbidden,
                  `${exp.category} ${project_id} must not keep a stale/other digest`,
                );
              }
              // An advanced (agreed) project is never simultaneously deferred.
              assert.ok(!reviewSet.has(project_id), 'agreed project is not a project review');
              assert.ok(!conflictSet.has(project_id), 'agreed project is not a project conflict');
              break;
            }

            case 'unchanged': {
              // Pushed (a changed-local-outgoing push) OR deferred (Review/
              // Conflict) ⇒ the baseline is left at its prior recorded value and
              // never advances to the local or incoming version.
              assert.ok(baseline, `${exp.category} ${project_id} keeps its prior baseline`);
              assert.equal(
                baseline.digest,
                exp.expectedDigest,
                `${exp.category} ${project_id} baseline must be unchanged`,
              );
              for (const forbidden of exp.forbiddenDigests ?? []) {
                assert.notEqual(
                  baseline.digest,
                  forbidden,
                  `${exp.category} ${project_id} baseline must not advance on push/deferral`,
                );
              }
              if (exp.defer === 'review') {
                assert.ok(
                  reviewSet.has(recordingRef),
                  `${exp.category} ${project_id} must be deferred to Review`,
                );
              } else if (exp.defer === 'conflict') {
                assert.ok(
                  conflictSet.has(recordingRef),
                  `${exp.category} ${project_id} must be deferred to Conflict`,
                );
              } else {
                // A changed-local-outgoing unit is a routine automatic push, never
                // a deferral.
                assert.ok(
                  !reviewSet.has(recordingRef),
                  `${exp.category} ${project_id} must not be a Review`,
                );
                assert.ok(
                  !conflictSet.has(recordingRef),
                  `${exp.category} ${project_id} must not be a Conflict`,
                );
              }
              break;
            }

            default:
              break;
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  // ── Part B: adoption (outside a cycle) advances to resolved-against incoming ─

  /** A step record for the adoption scenarios. */
  const arbAdoptStep = fc.record({
    uuid: arbId,
    logical_id: fc.constantFrom('a', 'b', 'c'),
    step_number: fc.integer({ min: 0, max: 10 }),
    deleted: fc.boolean(),
  });

  const arbAdoption = fc.record({
    // Ids distinct by construction: the adopted recording, a sibling, and a
    // stale-only recording the incoming project lacks.
    ids: fc.uniqueArray(arbId, { minLength: 3, maxLength: 3 }),
    project_id: arbId,
    // The unit level × the adoption: each pair is an adoption to an incoming version.
    level: fc.constantFrom('recording', 'project'),
    adopt: fc.constantFrom('accept', 'resolve', 'resolve-delete'),
    localSteps: fc.array(arbAdoptStep, { maxLength: 3 }),
    incomingSteps: fc.array(arbAdoptStep, { maxLength: 3 }),
    siblingSteps: fc.array(arbAdoptStep, { maxLength: 3 }),
    seedStaleBaseline: fc.boolean(),
  });

  it('adopting a change (accept review / resolve conflict) advances the baseline PER-UNIT to the resolved-against incoming version, not to the adopted state, with no transport', async () => {
    await fc.assert(
      fc.asyncProperty(arbAdoption, async (scenario) => {
        const { project_id, level, adopt } = scenario;
        const [recording_id, sibling_id, staleOnly_id] = scenario.ids;
        const localSteps = jsonNormalize(scenario.localSteps);
        const incomingSteps = jsonNormalize(scenario.incomingSteps);
        const siblingRec = recOf(sibling_id, 'sibling', jsonNormalize(scenario.siblingSteps));
        const projectLevel = level === 'project';
        const deletion = adopt === 'resolve-delete';
        // A delete-vs-change conflict exists only against a prior baseline, so
        // the deletion resolution always seeds one, at either level.
        const seedStaleBaseline = scenario.seedStaleBaseline || deletion;
        const unitRef = projectLevel ? project_id : `${project_id}:${recording_id}`;

        // For a resolution, the adopted state's markers (`merged`, `-resolved`)
        // keep it apart from the incoming version (`incoming`, `-incoming`), and
        // the stale baseline's (`stale`, `-stale`, `stale-only`) keep it apart
        // from both; an acceptance adopts the incoming version itself.
        const localRecording = recOf(recording_id, 'local', localSteps);
        const localProject = projOf(project_id, [localRecording, siblingRec]);
        const incomingRecording = recOf(recording_id, 'incoming', incomingSteps);
        const incomingProject = projOf(project_id, [localRecording, siblingRec], '-incoming');

        const state = createEmptySyncState();
        const stale = [recOf(recording_id, 'stale', localSteps), siblingRec];
        if (projectLevel) stale.push(recOf(staleOnly_id, 'stale-only', []));
        if (seedStaleBaseline) {
          advanceBaseline(state, project_id, projOf(project_id, stale, '-stale'), FIXED_NOW);
        }

        let fetchCalled = false;
        globalThis.fetch = async () => {
          fetchCalled = true;
          return makeResponse(200, null);
        };

        const incoming = projectLevel ? incomingProject : incomingRecording;
        const local = projectLevel ? localProject : localRecording;
        let result;
        let adopted;
        if (adopt === 'accept') {
          upsertReview(state, unitRef, incoming, FIXED_NOW);
          result = acceptReview(state, [localProject], unitRef, { now: FIXED_NOW });
          // A review of the project's own name and metadata adopts those
          // fields alone, every recording kept as it is (SP-10).
          adopted = projectLevel ? { ...localProject, name: incomingProject.name } : incoming;
        } else {
          // A deletion resolves a delete-vs-change conflict at either level:
          // the local side is null and the unit absent locally (the project
          // passed without the recording, or no project at all), the incoming
          // side the changed unit.
          upsertConflict(state, unitRef, deletion ? null : local, incoming, FIXED_NOW);
          adopted = deletion
            ? { deleted: true }
            : projectLevel
              ? projOf(project_id, [localRecording, siblingRec], '-resolved')
              : recOf(recording_id, 'merged', [...localSteps, ...incomingSteps]);
          result = resolveConflict(
            state,
            deletion ? (projectLevel ? [] : [projOf(project_id, [siblingRec])]) : [localProject],
            unitRef,
            adopted,
            { now: FIXED_NOW },
          );
        }

        assert.equal(fetchCalled, false, 'adoption must not perform any sync transport');
        assert.equal(result.ok, true, `adoption of a pending item must succeed: ${result.reason}`);
        assert.equal(getItem(state, unitRef), null, 'the adopted item is cleared');

        const baseline = getBaseline(state, project_id);
        assert.ok(baseline, 'a baseline exists after adoption');
        const adoptedProject = findProject(result.projects, project_id) ?? null;
        assert.deepStrictEqual(
          projectLevel ? adoptedProject : findRecording(adoptedProject, recording_id),
          deletion ? null : adopted,
          'the adopted unit is applied to local data',
        );
        if (adopt === 'resolve') {
          assert.notEqual(
            projectLevel ? baseline.digest : getRecordingBaselineDigest(baseline, recording_id),
            projectLevel ? digestProject(adopted) : digestRecording(adopted),
            'the baseline does not advance to the adopted state',
          );
        }
        if (projectLevel && !deletion) {
          // A review or a Conflict of the project's own name and metadata
          // decides them alone (SP-10, SP-16).
          assert.equal(
            baseline.digest,
            digestProject({ ...incomingProject, recordings: seedStaleBaseline ? stale : [] }),
            'the agreement on the own fields alone advances, every recording entry as it was',
          );
        } else if (projectLevel) {
          assert.equal(
            baseline.digest,
            digestProject(incomingProject),
            'the whole project baseline advances to the incoming project',
          );
        } else {
          assert.equal(
            getRecordingBaselineDigest(baseline, recording_id),
            digestRecording(incomingRecording),
            'baseline must advance per-unit to the resolved-against incoming version',
          );
          if (seedStaleBaseline) {
            assert.equal(
              getRecordingBaselineDigest(baseline, sibling_id),
              digestRecording(siblingRec),
              "a sibling's baseline entry is untouched",
            );
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('accepting a project-level deletion review clears the project baseline', () => {
    const state = createEmptySyncState();
    const proj = projOf('p', []);
    advanceBaseline(state, 'p', proj, FIXED_NOW);
    upsertReview(state, 'p', null, FIXED_NOW);
    const result = acceptReview(state, [proj], 'p', { now: FIXED_NOW });
    assert.equal(result.ok, true, String(result.reason));
    assert.equal(getItem(state, 'p'), null, 'the adopted item is cleared');
    assert.equal(getBaseline(state, 'p'), null, 'no project baseline is left');
  });

  it("accepting a recording-level deletion review removes that recording's baseline entry and leaves its siblings", () => {
    const state = createEmptySyncState();
    const gone = recOf('r-gone', 'agreed', []);
    const sibling = recOf('r-sibling', 'agreed', []);
    advanceBaseline(state, 'p', projOf('p', [gone, sibling]), FIXED_NOW);
    upsertReview(state, 'p:r-gone', null, FIXED_NOW);
    const result = acceptReview(state, [projOf('p', [gone, sibling])], 'p:r-gone', {
      now: FIXED_NOW,
    });
    assert.equal(result.ok, true, String(result.reason));
    assert.equal(getItem(state, 'p:r-gone'), null, 'the adopted item is cleared');
    const baseline = getBaseline(state, 'p');
    assert.equal(getRecordingBaselineDigest(baseline, 'r-gone'), null, 'the entry is removed');
    assert.equal(
      getRecordingBaselineDigest(baseline, 'r-sibling'),
      digestRecording(sibling),
      "a sibling's baseline entry is untouched",
    );
  });

  // ── Part C: declining (outside a cycle) advances NOTHING ───────────

  const arbDecline = fc.record({
    project_id: arbId,
    recording_id: arbId,
    localSteps: fc.array(arbAdoptStep, { maxLength: 3 }),
    incomingSteps: fc.array(arbAdoptStep, { maxLength: 3 }),
    seedStaleBaseline: fc.boolean(),
  });

  it('declining a Review keeps local and advances NO baseline, with no transport', async () => {
    await fc.assert(
      fc.asyncProperty(arbDecline, async (scenario) => {
        const { project_id, recording_id, seedStaleBaseline } = scenario;
        // Normalize generated step arrays to plain prototype (see Part B).
        const localSteps = jsonNormalize(scenario.localSteps);
        const incomingSteps = jsonNormalize(scenario.incomingSteps);
        const unitRef = `${project_id}:${recording_id}`;

        const localProject = projOf(project_id, [recOf(recording_id, 'local', localSteps)]);
        const incomingRecording = recOf(recording_id, 'incoming', incomingSteps);

        const state = createEmptySyncState();
        let staleBaselineProject = null;
        if (seedStaleBaseline) {
          staleBaselineProject = projOf(project_id, [recOf(recording_id, 'stale', localSteps)]);
          advanceBaseline(state, project_id, staleBaselineProject, FIXED_NOW);
        }

        // Declining must never reach the network — record any fetch call.
        let fetchCalled = false;
        globalThis.fetch = async () => {
          fetchCalled = true;
          return makeResponse(200, null);
        };

        upsertReview(state, unitRef, incomingRecording, FIXED_NOW);
        const result = declineReview(state, [localProject], unitRef);

        // Declining is entirely client-side and never pushes.
        assert.equal(fetchCalled, false, 'decline must not perform any sync transport');
        assert.equal(result.ok, true, 'declining a PENDING review must succeed');

        // Local is kept unchanged — the incoming change was not applied.
        const keptProject = findProject(result.projects, project_id);
        assert.deepStrictEqual(keptProject, localProject, 'declining keeps local unchanged');

        // The baseline did NOT advance: absent stays absent; a prior
        // baseline stays exactly where it was.
        const baseline = getBaseline(state, project_id);
        if (seedStaleBaseline) {
          assert.ok(baseline, 'a previously-recorded baseline survives a decline');
          assert.equal(
            baseline.digest,
            digestProject(staleBaselineProject),
            'declining must not advance the recorded baseline',
          );
        } else {
          assert.equal(baseline, null, 'declining must not create a baseline');
        }
      }),
      { numRuns: 200 },
    );
  });

  // ── Deterministic regression examples ─────────────────────────────────────

  it('a brand-new local project is pushed but receives no baseline', async () => {
    const ID = '018f0000-0000-7000-8000-000000000001';
    const local = projOf(ID, [recOf('018f0000-0000-7000-8000-0000000000a1', 'base', [])]);
    const putLog = [];
    installMockFetch([], new Map(), putLog); // empty server manifest
    const store = makeStore(createEmptySyncState());

    const { result } = await sync(
      SERVER,
      null,
      [local],
      STUB_SCHEMA,
      () => true,
      store,
      makeLiveState(),
    );

    assert.equal(result.halted, false);
    assert.ok(
      putLog.includes(`${SERVER}/projects/${encodeURIComponent(ID)}`),
      'the project was pushed',
    );
    assert.equal(getBaseline(store.getState(), ID), null, 'push created no baseline');
  });

  it('an already-converged project repairs a stale baseline to the pull-confirmed agreed state', async () => {
    const ID = '018f0000-0000-7000-8000-000000000002';
    const RID = '018f0000-0000-7000-8000-0000000000b2';
    const agreed = projOf(ID, [recOf(RID, 'agreed', [])]);
    const stale = projOf(ID, [recOf(RID, 'stale', [])], '-stale');

    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, stale, FIXED_NOW);
    assert.notEqual(digestProject(agreed), digestProject(stale));

    const putLog = [];
    installMockFetch(
      [{ project_id: ID, name: agreed.name }],
      new Map([[ID, buildPayload(agreed)]]),
      putLog,
    );
    const store = makeStore(seed);

    await sync(SERVER, null, [agreed], STUB_SCHEMA, () => true, store, makeLiveState());

    const baseline = getBaseline(store.getState(), ID);
    assert.equal(baseline.digest, digestProject(agreed), 'baseline repaired to the agreed state');
    assert.notEqual(baseline.digest, digestProject(stale), 'the stale baseline was overwritten');
  });

  it('a changed-local-outgoing unit is pushed but its baseline is NOT advanced', async () => {
    const ID = '018f0000-0000-7000-8000-000000000004';
    const RID = '018f0000-0000-7000-8000-0000000000d4';
    // Last-agreed baseline == the server's current state; local has moved on.
    const baselineProject = projOf(ID, [recOf(RID, 'base', [])]);
    const local = projOf(ID, [
      recOf(RID, 'local-edit', [{ uuid: 'u1', logical_id: 'a', step_number: 0, deleted: false }]),
    ]);

    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, baselineProject, FIXED_NOW);

    const putLog = [];
    installMockFetch(
      [{ project_id: ID, name: baselineProject.name }],
      new Map([[ID, buildPayload(baselineProject)]]), // server still at baseline
      putLog,
    );
    const store = makeStore(seed);

    const { result } = await sync(
      SERVER,
      null,
      [local],
      STUB_SCHEMA,
      () => true,
      store,
      makeLiveState(),
    );

    assert.equal(result.halted, false);
    // The local edit was pushed automatically ...
    assert.ok(
      putLog.includes(`${SERVER}/projects/${encodeURIComponent(ID)}`),
      'the changed-local-outgoing unit was pushed',
    );
    // ... but the baseline stayed at the prior agreed state.
    const baseline = getBaseline(store.getState(), ID);
    assert.equal(
      baseline.digest,
      digestProject(baselineProject),
      'the baseline is unchanged after a push',
    );
    assert.notEqual(
      baseline.digest,
      digestProject(local),
      'the baseline did not advance to the pushed local state',
    );
    // The unit is a routine push, never a deferral.
    assert.equal(result.review.length, 0, 'changed-local-outgoing is not a Review');
    assert.equal(result.conflicts.length, 0, 'changed-local-outgoing is not a Conflict');
  });

  it('a fast-forward changed-incoming auto-applies and advances the baseline to the incoming version', async () => {
    const ID = '018f0000-0000-7000-8000-000000000005';
    const RID = '018f0000-0000-7000-8000-0000000000e5';
    const baseStep = { uuid: 'u1', logical_id: 'a', step_number: 0, deleted: false };
    const extraStep = { uuid: 'u2', logical_id: 'a', step_number: 1, deleted: false };

    // Last-agreed baseline == local (unchanged locally); incoming appends a step
    // (a true append-only fast-forward).
    const baselineProject = projOf(ID, [recOf(RID, 'ff', [baseStep])]);
    const local = projOf(ID, [recOf(RID, 'ff', [baseStep])]);
    const incomingRec = recOf(RID, 'ff', [baseStep, extraStep]);
    const incoming = projOf(ID, [incomingRec]);

    const seed = createEmptySyncState();
    setSettings(seed, { autoAcceptUpdates: true }); // the auto-accept path requires the toggle ON
    advanceBaseline(seed, ID, baselineProject, FIXED_NOW);

    const putLog = [];
    installMockFetch(
      [{ project_id: ID, name: incoming.name }],
      new Map([[ID, buildPayload(incoming)]]),
      putLog,
    );
    const store = makeStore(seed);

    const { result } = await sync(
      SERVER,
      null,
      [local],
      STUB_SCHEMA,
      () => true,
      store,
      makeLiveState(),
    );

    assert.equal(result.halted, false);
    // The fast-forward was auto-applied (not deferred to Review).
    assert.deepStrictEqual(result.autoAppliedUpdates, [`${ID}:${RID}`]);
    assert.equal(result.review.length, 0, 'a fast-forward is auto-applied, not reviewed');

    const baseline = getBaseline(store.getState(), ID);
    // The recording's baseline entry advanced PER-UNIT to the incoming version.
    assert.equal(
      getRecordingBaselineDigest(baseline, RID),
      digestRecording(incomingRec),
      'baseline advanced to the incoming (fast-forward) version',
    );
    assert.notEqual(
      getRecordingBaselineDigest(baseline, RID),
      digestRecording(recOf(RID, 'ff', [baseStep])),
      'baseline no longer holds the pre-fast-forward version',
    );
  });

  it('accepting a review advances the baseline to the incoming (resolved-against) version', () => {
    const ID = '018f0000-0000-7000-8000-000000000003';
    const RID = '018f0000-0000-7000-8000-0000000000c3';
    const local = projOf(ID, [
      recOf(RID, 'local', [{ uuid: 'u1', logical_id: 'a', step_number: 0, deleted: false }]),
    ]);
    const incoming = recOf(RID, 'incoming', [
      { uuid: 'u1', logical_id: 'a', step_number: 0, deleted: false },
      { uuid: 'u2', logical_id: 'a', step_number: 0, deleted: false },
    ]);

    const state = createEmptySyncState();
    upsertReview(state, `${ID}:${RID}`, incoming, FIXED_NOW);

    const result = acceptReview(state, [local], `${ID}:${RID}`, { now: FIXED_NOW });

    assert.equal(result.ok, true);
    const baseline = getBaseline(state, ID);
    // For an accept the resolved-against version equals the adopted version, so
    // the recording's baseline entry is the incoming recording.
    assert.equal(getRecordingBaselineDigest(baseline, RID), digestRecording(incoming));
    // The accepted recording in local data equals the incoming version.
    const acceptedRec = findRecording(findProject(result.projects, ID), RID);
    assert.deepStrictEqual(acceptedRec, incoming);
  });

  it('resolving a conflict by merging advances the baseline to the resolved-against incoming version, not the merged state', () => {
    const ID = '018f0000-0000-7000-8000-000000000006';
    const RID = '018f0000-0000-7000-8000-0000000000f6';
    const localStep = { uuid: 'uL', logical_id: 'a', step_number: 0, deleted: false };
    const incomingStep = { uuid: 'uI', logical_id: 'b', step_number: 0, deleted: false };

    const localRec = recOf(RID, 'local', [localStep]);
    const local = projOf(ID, [localRec]);
    const incomingRec = recOf(RID, 'incoming', [incomingStep]);
    // The user adopts an append-only superset of BOTH sides — a genuine merge,
    // distinct from the resolved-against incoming version.
    const merged = recOf(RID, 'merged', [localStep, incomingStep]);

    const state = createEmptySyncState();
    upsertConflict(state, `${ID}:${RID}`, localRec, incomingRec, FIXED_NOW);

    const result = resolveConflict(state, [local], `${ID}:${RID}`, merged, { now: FIXED_NOW });

    assert.equal(result.ok, true);
    // The merged state is what landed in local data ...
    assert.deepStrictEqual(findRecording(findProject(result.projects, ID), RID), merged);

    const baseline = getBaseline(state, ID);
    // ... but the baseline advanced to the RESOLVED-AGAINST INCOMING version,
    // so the merged state reads as changed-local-outgoing next cycle.
    assert.equal(getRecordingBaselineDigest(baseline, RID), digestRecording(incomingRec));
    assert.notEqual(
      getRecordingBaselineDigest(baseline, RID),
      digestRecording(merged),
      'baseline must not advance to the adopted (merged) state',
    );
  });

  it('declining a review does not advance the baseline', () => {
    const ID = '018f0000-0000-7000-8000-000000000007';
    const RID = '018f0000-0000-7000-8000-000000000a07';
    const local = projOf(ID, [recOf(RID, 'local', [])]);
    const incoming = recOf(RID, 'incoming', [
      { uuid: 'u1', logical_id: 'a', step_number: 0, deleted: false },
    ]);

    const state = createEmptySyncState();
    upsertReview(state, `${ID}:${RID}`, incoming, FIXED_NOW);

    const result = declineReview(state, [local], `${ID}:${RID}`);

    assert.equal(result.ok, true);
    // No baseline was created by declining.
    assert.equal(getBaseline(state, ID), null, 'declining advances no baseline');
    // Local is kept unchanged.
    assert.deepStrictEqual(findProject(result.projects, ID), local);
  });

  // Regression: noissue — a recording's agreement recorded in a project with no baseline seeded the project's own name and metadata from the local project, so a pending no-baseline project conflict became a review on the next cycle.
  it('regression_noissue_recording_agreement_seeds_no_project_meta', async () => {
    const ID = '018f0000-0000-7000-8000-000000000008';
    const R1 = '018f0000-0000-7000-8000-000000000a08';
    const R2 = '018f0000-0000-7000-8000-000000000b08';
    // No baseline; the project's own name differs between the sides, and the
    // server also carries a recording the local side has never seen.
    const local = projOf(ID, [recOf(R1, 'one', [])], '-local');
    const server = projOf(ID, [recOf(R1, 'one', []), recOf(R2, 'two', [])], '-server');
    installMockFetch(
      [{ project_id: ID, name: server.name }],
      new Map([[ID, buildPayload(server)]]),
      [],
    );
    const store = makeStore(createEmptySyncState());

    // Cycle 1: the project's own unit has no baseline and differs → a conflict;
    // the brand-new recording is auto-added and recorded in the baseline, and
    // so is the recording the pull finds equal on both sides.
    const first = await sync(
      SERVER,
      null,
      [local],
      STUB_SCHEMA,
      () => true,
      store,
      makeLiveState(),
    );
    assert.deepEqual(first.result.conflicts, [ID]);
    assert.ok(
      findRecording(findProject(first.projects, ID), R2),
      'the brand-new recording was auto-added',
    );
    const seeded = getBaseline(store.getState(), ID).agreedState;
    assert.equal(seeded.project_id, ID);
    assert.deepEqual(
      seeded.recordings.map((r) => r.recording_id),
      [R1, R2],
      'only the recordings are agreed',
    );
    assert.deepEqual(
      Object.keys(seeded).sort(),
      ['project_id', 'recordings'],
      "no agreement is recorded on the project's own fields",
    );

    // Cycle 2, nothing changed on either side: the project's own unit still has
    // no agreement, so it stays a conflict rather than becoming a review.
    const second = await sync(
      SERVER,
      null,
      first.projects,
      STUB_SCHEMA,
      () => true,
      store,
      makeLiveState(),
    );
    assert.deepEqual(second.result.conflicts, [ID]);
    assert.deepEqual(second.result.review, []);
    assert.equal(getItem(store.getState(), ID)?.kind, 'conflict');
  });
});

// ─── A recording equal on both sides in a project that differs ───────────────

// Regression: #968 — a recording equal on both sides got no new baseline entry
// when another unit of its project differed, so a later change to it on the
// server alone was reported as a conflict instead of a review. A pull that
// shows a recording equal on both sides confirms agreement on that recording
// (SP-9 already-converged, SP-10), whatever its siblings do.
describe('a recording equal on both sides while another unit of its project differs', () => {
  const ID = '018f0000-0000-7000-8000-000000000968';
  const R = '018f0000-0000-7000-8000-0000000009a1';
  const R2 = '018f0000-0000-7000-8000-0000000009a2';
  const s = (n) => ({ uuid: `u${n}`, logical_id: `l${n}`, step_number: n, deleted: false });
  const v0 = recOf(R, 'r', [s(1)]);
  const v1 = recOf(R, 'r', [s(1), s(2)]);
  const v2 = recOf(R, 'r', [s(1), s(2), s(3)]);
  const sib0 = recOf(R2, 's', [s(11)]);
  const sib1 = recOf(R2, 's', [s(11), s(12)]);
  const entry = (store, rid) => getRecordingBaselineDigest(getBaseline(store.getState(), ID), rid);

  /** One cycle of `local` against `server`, with `locked` recording ids. */
  async function cycle(store, local, server, locked = [], pending = []) {
    const putLog = [];
    installMockFetch(
      [{ project_id: ID, name: server.name }],
      new Map([[ID, buildPayload(server)]]),
      putLog,
    );
    const { result } = await sync(
      SERVER,
      null,
      [local],
      STUB_SCHEMA,
      () => true,
      store,
      makeLiveState(locked, pending),
    );
    return { result, putLog };
  }

  /** Agreed on R at v0 and R2 at sib0; here R moved to v1. */
  function agreedThenEdited() {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [v0, sib0]), FIXED_NOW);
    return makeStore(seed);
  }

  it('regression_968_a_later_server_change_to_it_is_a_review_not_a_conflict', async () => {
    const store = agreedThenEdited();
    // R is pushed at v1: the server still shows v0, so the cycle keeps v1 as sent.
    const pushed = await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v0, sib0]));
    assert.equal(pushed.putLog.length, 1, 'R was pushed');
    // The next pull shows R at v1 on the server, and R2 changed by another device.
    const confirmed = await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));
    assert.deepEqual(confirmed.result.review, [`${ID}:${R2}`]);
    // Another device then appends to R; R here is as the server confirmed it.
    const later = await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v2, sib1]));

    assert.deepEqual(later.result.conflicts, [], 'no conflict on R');
    assert.ok(later.result.review.includes(`${ID}:${R}`), 'the change to R is a review');
  });

  it('advances its own baseline entry, with its sibling entries untouched', async () => {
    const store = agreedThenEdited();

    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));

    assert.equal(entry(store, R), digestRecording(v1), 'R agreed at the version both sides hold');
    assert.equal(entry(store, R2), digestRecording(sib0), 'R2 keeps its entry');
    assert.equal(
      getBaseline(store.getState(), ID).agreedState.name,
      projOf(ID, []).name,
      "the project's own name and metadata keep their agreement",
    );
  });

  it('drops the versions this client kept of it', async () => {
    const store = agreedThenEdited();
    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v0, sib0]));
    assert.ok(store.getState().sentVersions?.[ID], 'a version of R is kept after its push');

    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));

    assert.equal(store.getState().sentVersions?.[ID], undefined, 'no kept version is left');
  });

  it('records an entry for it where it had none', async () => {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [sib0]), FIXED_NOW);
    const store = makeStore(seed);

    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));

    assert.equal(entry(store, R), digestRecording(v1));
    assert.equal(entry(store, R2), digestRecording(sib0));
  });

  it('records every agreement in one project in the order each outcome lands, beside the other outcomes', async () => {
    const id = (n) => `018f0000-0000-7000-8000-0000000009${n}`;
    const rec = (n, steps) => recOf(id(n), `m${n}`, steps.map(s));
    const [A0, A1] = [rec('b1', [1]), rec('b1', [1, 2])];
    const [B0, B1] = [rec('b2', [1]), rec('b2', [1, 3])];
    const [C0, C1, C2] = [rec('b3', [1]), rec('b3', [1, 4]), rec('b3', [1, 5])];
    const D0 = rec('b4', [1]);
    const [E0, E1] = [rec('b5', [1]), rec('b5', [1, 6])];
    const F1 = rec('b6', [1, 7]);
    const N1 = rec('b7', [1]);
    const X1 = rec('b8', [1, 8]);
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [A0, B0, C0, D0, E0]), FIXED_NOW);
    setSettings(seed, { autoAcceptUpdates: true });
    const store = makeStore(seed);

    // The project's own fields, A, B and F agree; C diverges; E is a
    // fast-forward applied; X is new on the server; D is gone on both sides;
    // N is new here.
    await cycle(
      store,
      projOf(ID, [A1, B1, N1, C1, E0, F1], '-new'),
      projOf(ID, [A1, X1, B1, C2, E1, F1], '-new'),
    );

    const expected = { ...projOf(ID, [A1, B1, C0, E1, F1, X1], '-new') };
    const baseline = getBaseline(store.getState(), ID);
    assert.deepEqual(
      baseline.agreedState.recordings.map((r) => r.recording_id),
      expected.recordings.map((r) => r.recording_id),
    );
    assert.equal(baseline.digest, digestProject(expected));
  });

  it('leaves the entry of a locked recording as it was, also one holding actions not yet committed', async () => {
    const locked = agreedThenEdited();
    await cycle(locked, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]), [R]);
    assert.equal(entry(locked, R), digestRecording(v0), 'locked');

    const held = agreedThenEdited();
    const { result } = await cycle(held, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]), [R], [R]);
    assert.equal(result.halted, false, 'the held recording is locked, so the cycle runs');
    assert.equal(entry(held, R), digestRecording(v0), 'held');
  });

  /**
   * Agreed on R at v0 and R2 at sib0, with a conflict stored for R whose side
   * here holds v2, an edit other than v1, the version both sides come to hold.
   */
  function conflictStored() {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [v0, sib0]), FIXED_NOW);
    upsertConflict(seed, `${ID}:${R}`, v2, v1, FIXED_NOW);
    return makeStore(seed);
  }

  it('leaves the entry and the conflict of a recording whose conflict holds another version here as they were', async () => {
    const store = conflictStored();
    const before = structuredClone(store.getState());

    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));

    assert.equal(entry(store, R), digestRecording(v0), 'the entry stays');
    assert.deepEqual(store.getState().conflicts[`${ID}:${R}`], before.conflicts[`${ID}:${R}`]);
  });

  it('surfaces a later edit here to such a recording as a conflict holding it', async () => {
    const store = conflictStored();
    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));

    const { result } = await cycle(store, projOf(ID, [v2, sib0]), projOf(ID, [v1, sib1]));

    assert.ok(result.conflicts.includes(`${ID}:${R}`), 'the edit is a conflict');
    const item = getItem(store.getState(), `${ID}:${R}`);
    assert.equal(digestRecording(item.local), digestRecording(v2), 'it holds the edit');
  });

  it('clears a review of it, whatever version the server offered, and its entry advances', async () => {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [v0, sib0]), FIXED_NOW);
    upsertReview(seed, `${ID}:${R}`, v2, FIXED_NOW);
    const store = makeStore(seed);

    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));

    assert.equal(getItem(store.getState(), `${ID}:${R}`), null, 'the review is cleared');
    assert.equal(entry(store, R), digestRecording(v1), 'R agreed at the version both sides hold');
  });

  // A dismissal is a decision already made, not one waiting: the recording's
  // entry advances like any other's, and the dismissal stays stored.
  const declined = recOf(R, 'r', [s(1), s(2), s(4)]);
  const v3 = recOf(R, 'r', [s(1), s(2), s(5)]);

  /** Agreed on R at v0, a version of R declined, then a pull finding R equal at v1. */
  async function dismissedThenEqual(settings = {}) {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [v0, sib0]), FIXED_NOW);
    recordDismissedIncoming(seed, `${ID}:${R}`, digestRecording(declined));
    setSettings(seed, settings);
    const store = makeStore(seed);
    await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v1, sib1]));
    return store;
  }

  it('advances the entry of a recording that has only a dismissal stored, and keeps the dismissal', async () => {
    const store = await dismissedThenEqual();

    assert.equal(entry(store, R), digestRecording(v1), 'R agreed at the version both sides hold');
    assert.equal(store.getState().dismissedIncoming[`${ID}:${R}`], digestRecording(declined));
  });

  it('offers a later server change to a recording that has only a dismissal stored as a review', async () => {
    const store = await dismissedThenEqual();

    const { result } = await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [v3, sib1]));

    assert.deepEqual(result.conflicts, [], 'no conflict on R');
    assert.ok(result.review.includes(`${ID}:${R}`), 'the change to R is a review');
  });

  it('neither offers nor auto-applies the declined version of that recording served again', async () => {
    for (const autoAcceptUpdates of [false, true]) {
      const store = await dismissedThenEqual({ autoAcceptUpdates });

      const { result } = await cycle(store, projOf(ID, [v1, sib0]), projOf(ID, [declined, sib1]));

      const tag = `auto-accept ${autoAcceptUpdates}`;
      assert.ok(!result.review.includes(`${ID}:${R}`), `${tag}: not offered as a review`);
      assert.ok(!result.conflicts.includes(`${ID}:${R}`), `${tag}: not offered as a conflict`);
      assert.ok(!result.autoAppliedUpdates.includes(`${ID}:${R}`), `${tag}: not auto-applied`);
      assert.equal(entry(store, R), digestRecording(v1), `${tag}: the entry stays`);
    }
  });

  it('pushes a later edit here to a recording that has only a dismissal stored', async () => {
    const store = await dismissedThenEqual();

    const { result, putLog } = await cycle(store, projOf(ID, [v2, sib0]), projOf(ID, [v1, sib1]));

    assert.deepEqual(result.conflicts, [], 'no conflict on R');
    assert.equal(putLog.length, 1, 'the edit was pushed');
  });
});

// ─── The project's own unit equal on both sides while a recording differs ────

// Regression: #969 — a project's name and metadata equal on both sides kept the old agreed name when a recording of the project differed, so a later rename on the server alone was reported as a conflict instead of a review.
describe("a project's own name and metadata equal on both sides while a recording differs", () => {
  const ID = '018f0000-0000-7000-8000-000000000969';
  const R = '018f0000-0000-7000-8000-0000000009c1';
  const R2 = '018f0000-0000-7000-8000-0000000009c2';
  const s = (n) => ({ uuid: `u${n}`, logical_id: `l${n}`, step_number: n, deleted: false });
  const r0 = recOf(R, 'r', [s(1)]);
  const sib0 = recOf(R2, 's', [s(11)]);
  const sib1 = recOf(R2, 's', [s(11), s(12)]);
  const agreed = () => getBaseline(store_.getState(), ID).agreedState;
  let store_;

  /** One cycle of `local` against `server`. */
  async function cycle(local, server) {
    const putLog = [];
    installMockFetch(
      [{ project_id: ID, name: server.name }],
      new Map([[ID, buildPayload(server)]]),
      putLog,
    );
    const { result } = await sync(
      SERVER,
      null,
      [local],
      STUB_SCHEMA,
      () => true,
      store_,
      makeLiveState(),
    );
    return { result, putLog };
  }

  /** Agreed on the project's first name, R at r0 and R2 at sib0. */
  function agreedStore() {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [r0, sib0]), FIXED_NOW);
    return makeStore(seed);
  }

  it('regression_969_a_later_server_rename_is_a_review_not_a_conflict', async () => {
    store_ = agreedStore();
    const pushed = await cycle(projOf(ID, [r0, sib0], '-renamed'), projOf(ID, [r0, sib0]));
    assert.equal(pushed.putLog.length, 1, 'the rename was pushed');
    const confirmed = await cycle(
      projOf(ID, [r0, sib0], '-renamed'),
      projOf(ID, [r0, sib1], '-renamed'),
    );
    assert.deepEqual(confirmed.result.review, [`${ID}:${R2}`]);

    const later = await cycle(
      projOf(ID, [r0, sib0], '-renamed'),
      projOf(ID, [r0, sib1], '-renamed-elsewhere'),
    );

    assert.deepEqual(later.result.conflicts, [], 'no conflict on the project');
    assert.ok(later.result.review.includes(ID), 'the rename is a review');
  });

  it('advances the agreed name and metadata, with the recording entries untouched', async () => {
    store_ = agreedStore();

    await cycle(projOf(ID, [r0, sib0], '-renamed'), projOf(ID, [r0, sib1], '-renamed'));

    assert.equal(agreed().name, `proj-${ID}-renamed`);
    const recordings = getBaseline(store_.getState(), ID);
    assert.equal(getRecordingBaselineDigest(recordings, R), digestRecording(r0));
    assert.equal(getRecordingBaselineDigest(recordings, R2), digestRecording(sib0));
  });

  it("drops the versions this client kept of the project's own unit", async () => {
    store_ = agreedStore();
    await cycle(projOf(ID, [r0, sib0], '-renamed'), projOf(ID, [r0, sib0]));
    assert.ok(store_.getState().sentVersions?.[ID], 'the rename sent is kept');

    await cycle(projOf(ID, [r0, sib0], '-renamed'), projOf(ID, [r0, sib1], '-renamed'));

    assert.equal(store_.getState().sentVersions?.[ID], undefined);
  });

  /** Agreed on the first name, with a review or conflict stored for the project's own unit. */
  function storedFor(what) {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [r0, sib0]), FIXED_NOW);
    const renamed = projOf(ID, [r0, sib0], '-renamed');
    if (what === 'review') upsertReview(seed, ID, renamed, FIXED_NOW);
    else upsertConflict(seed, ID, projOf(ID, [r0, sib0], '-here'), renamed, FIXED_NOW);
    return makeStore(seed);
  }

  it('leave the agreement and the item of the project that has one stored as they were', async () => {
    for (const what of ['review', 'conflict']) {
      store_ = storedFor(what);
      const before = structuredClone(store_.getState());

      await cycle(projOf(ID, [r0, sib0], '-renamed'), projOf(ID, [r0, sib1], '-renamed'));

      const after = store_.getState();
      assert.equal(agreed().name, `proj-${ID}`, `${what}: the agreed name stays`);
      assert.deepEqual(after.reviews[ID], before.reviews[ID], `${what}: review`);
      assert.deepEqual(after.conflicts[ID], before.conflicts[ID], `${what}: conflict`);
    }
  });

  it('surface a later rename here of a project that has one stored as a conflict holding it', async () => {
    for (const what of ['review', 'conflict']) {
      store_ = storedFor(what);
      await cycle(projOf(ID, [r0, sib0], '-renamed'), projOf(ID, [r0, sib1], '-renamed'));

      const { result } = await cycle(
        projOf(ID, [r0, sib0], '-again'),
        projOf(ID, [r0, sib1], '-renamed'),
      );

      assert.ok(result.conflicts.includes(ID), `${what}: the rename is a conflict`);
      const item = getItem(store_.getState(), ID);
      assert.equal(item.local.name, `proj-${ID}-again`, `${what}: it holds the rename`);
    }
  });

  // A dismissal is a decision already made, not one waiting: the agreement on
  // the project's own fields advances like any other, and the dismissal stays.
  const declinedProject = projOf(ID, [r0, sib1], '-declined');

  /** Agreed on the first name, a rename declined, then a pull finding the fields equal. */
  async function dismissedThenEqual() {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, projOf(ID, [r0, sib0]), FIXED_NOW);
    recordDismissedIncoming(seed, ID, digestProjectMetadata(declinedProject));
    store_ = makeStore(seed);
    await cycle(projOf(ID, [r0, sib0], '-renamed'), projOf(ID, [r0, sib1], '-renamed'));
  }

  it('advance the agreement of a project that has only a dismissal stored, and keep the dismissal', async () => {
    await dismissedThenEqual();

    assert.equal(agreed().name, `proj-${ID}-renamed`);
    assert.equal(store_.getState().dismissedIncoming[ID], digestProjectMetadata(declinedProject));
  });

  it('offer a later server rename of a project that has only a dismissal stored as a review', async () => {
    await dismissedThenEqual();

    const { result } = await cycle(
      projOf(ID, [r0, sib0], '-renamed'),
      projOf(ID, [r0, sib1], '-renamed-elsewhere'),
    );

    assert.deepEqual(result.conflicts, [], 'no conflict on the project');
    assert.ok(result.review.includes(ID), 'the rename is a review');
  });

  it('do not offer the declined rename of that project served again', async () => {
    await dismissedThenEqual();

    const { result } = await cycle(projOf(ID, [r0, sib0], '-renamed'), declinedProject);

    assert.ok(!result.review.includes(ID), 'not offered as a review');
    assert.ok(!result.conflicts.includes(ID), 'not offered as a conflict');
    assert.equal(agreed().name, `proj-${ID}-renamed`, 'the agreement stays');
  });

  it('push a later rename here of a project that has only a dismissal stored', async () => {
    await dismissedThenEqual();

    const { result, putLog } = await cycle(
      projOf(ID, [r0, sib0], '-again'),
      projOf(ID, [r0, sib1], '-renamed'),
    );

    assert.deepEqual(result.conflicts, [], 'no conflict on the project');
    assert.equal(putLog.length, 1, 'the rename was pushed');
  });

  it('records no agreement on them in a project that has no baseline', async () => {
    store_ = makeStore(createEmptySyncState());

    await cycle(projOf(ID, [r0, sib0]), projOf(ID, [r0, sib1]));

    assert.deepEqual(Object.keys(agreed()).sort(), ['project_id', 'recordings']);
  });
});

// ─── A stored review or conflict of a unit a pull finds equal on both sides ──

// Regression: #970 — a review left stored after both sides became equal kept
// the next edit here from reaching the server, and accepting it dropped that
// edit. A pull that finds a unit equal on both sides clears its review, and its
// conflict only when the conflict's version here is what both sides hold, and
// the entry advances; a conflict that stays keeps its unit's entry, also when
// the whole project is equal (SP-10).
describe('a review or conflict stored for a unit a pull finds equal on both sides', () => {
  const ID = '018f0000-0000-7000-8000-000000000970';
  const R = '018f0000-0000-7000-8000-0000000009d1';
  const R2 = '018f0000-0000-7000-8000-0000000009d2';
  const s = (n) => ({ uuid: `u${n}`, logical_id: `l${n}`, step_number: n, deleted: false });
  const v0 = recOf(R, 'r', [s(1)]);
  const v1 = recOf(R, 'r', [s(1), s(2)]);
  const v2 = recOf(R, 'r', [s(1), s(2), s(3)]);
  const vX = recOf(R, 'r', [s(1), s(9)]);
  const sib0 = recOf(R2, 's', [s(11)]);
  const sib1 = recOf(R2, 's', [s(11), s(12)]);
  const RR = `${ID}:${R}`;
  let onServer;
  let store;

  /** A server that keeps what is pushed. */
  function installServer() {
    const resp = (status, body) => makeResponse(status, body);
    globalThis.fetch = async (url, options) => {
      if ((options?.method ?? 'GET') === 'PUT') {
        const body = JSON.parse(options.body);
        onServer = { ...body.project, recordings: body.recordings };
        return resp(200, { ok: true });
      }
      if (url.endsWith('/projects')) return resp(200, [{ project_id: ID, name: onServer.name }]);
      return resp(200, buildPayload(onServer));
    };
  }

  /** Start agreed on `agreed`, with `seedFn` applied to the sync state. */
  function start(agreed, seedFn = () => {}) {
    const seed = createEmptySyncState();
    advanceBaseline(seed, ID, agreed, FIXED_NOW);
    seedFn(seed);
    store = makeStore(seed);
    onServer = structuredClone(agreed);
    installServer();
  }

  /** One cycle of `local` against the server as it stands. */
  async function cycle(local, locked = []) {
    const out = await sync(
      SERVER,
      null,
      [local],
      STUB_SCHEMA,
      () => true,
      store,
      makeLiveState(locked),
    );
    return { result: out.result, local: out.projects[0] };
  }

  const entry = (rid) => getRecordingBaselineDigest(getBaseline(store.getState(), ID), rid);
  const stepsOn = (project, rid) => findRecording(project, rid).steps.map((x) => x.uuid);

  it('regression_970_a_review_both_sides_have_since_made_goes_away_and_the_next_edit_is_sent', async () => {
    start(projOf(ID, [v0, sib0]));
    // Another device adds a step to R: R is offered for review.
    onServer = projOf(ID, [v1, sib0]);
    let out = await cycle(projOf(ID, [v0, sib0]));
    assert.deepEqual(out.result.review, [RR]);
    // The same step is added here by hand: the project is equal on both sides.
    out = await cycle(projOf(ID, [v1, sib0]));
    assert.deepEqual(out.result.review, []);
    assert.equal(getItem(store.getState(), RR), null, 'nothing is left to review');
    // A further step here reaches the server.
    out = await cycle(projOf(ID, [v2, sib0]));
    assert.deepEqual(out.result.conflicts, []);
    out = await cycle(out.local);
    assert.deepEqual(stepsOn(onServer, R), ['u1', 'u2', 'u3']);
    assert.deepEqual(stepsOn(out.local, R), ['u1', 'u2', 'u3']);
    assert.equal(acceptReview(store.getState(), [out.local], RR).reason, 'not-found');
  });

  it('clears such a review in a project that differs elsewhere, and the next edit is sent', async () => {
    start(projOf(ID, [v0, sib0]), (seed) => upsertReview(seed, RR, v1, FIXED_NOW));
    onServer = projOf(ID, [v1, sib1]);

    await cycle(projOf(ID, [v1, sib0]));

    assert.equal(getItem(store.getState(), RR), null, 'the review is cleared');
    assert.equal(entry(R), digestRecording(v1), 'R agreed at the version both sides hold');
    const { result } = await cycle(projOf(ID, [v2, sib0]));
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(stepsOn(onServer, R), ['u1', 'u2', 'u3'], 'the edit was sent');
  });

  it('clears such a review whose entry already holds that version, and the next edit is sent', async () => {
    // Stored before this rule: both sides and the entry at v1, the review still there.
    start(projOf(ID, [v1, sib0]), (seed) => upsertReview(seed, RR, v1, FIXED_NOW));
    onServer = projOf(ID, [v1, sib1]);

    await cycle(projOf(ID, [v1, sib0]));
    assert.equal(getItem(store.getState(), RR), null, 'the review is cleared');

    await cycle(projOf(ID, [v2, sib0]));
    assert.deepEqual(stepsOn(onServer, R), ['u1', 'u2', 'u3'], 'the edit was sent');
  });

  it('clears a review of a deletion and a conflict holding the agreed version here', async () => {
    const seeds = {
      'a review of a deletion': (seed) => upsertReview(seed, RR, null, FIXED_NOW),
      'a conflict holding the agreed version here': (seed) =>
        upsertConflict(seed, RR, v1, vX, FIXED_NOW),
    };
    for (const [what, seedFn] of Object.entries(seeds)) {
      start(projOf(ID, [v0, sib0]), seedFn);
      onServer = projOf(ID, [v1, sib0]);

      await cycle(projOf(ID, [v1, sib0]));

      assert.equal(getItem(store.getState(), RR), null, `${what}: cleared`);
      assert.equal(entry(R), digestRecording(v1), `${what}: R agreed`);
    }
  });

  it('clears a review the server has since replaced with the version made here, and the next edit is sent', async () => {
    start(projOf(ID, [v0, sib0]));
    onServer = projOf(ID, [v1, sib0]);
    let out = await cycle(projOf(ID, [v0, sib0]));
    assert.deepEqual(out.result.review, [RR]);
    // The server moves on to v2, and the same v2 is made here by hand.
    onServer = projOf(ID, [v2, sib0]);
    out = await cycle(projOf(ID, [v2, sib0]));
    assert.deepEqual(out.result.review, []);
    assert.equal(getItem(store.getState(), RR), null, 'the review is cleared');

    const v3 = recOf(R, 'r', [s(1), s(2), s(3), s(4)]);
    out = await cycle(projOf(ID, [v3, sib0]));

    assert.deepEqual(out.result.conflicts, []);
    assert.deepEqual(stepsOn(onServer, R), ['u1', 'u2', 'u3', 'u4'], 'the edit was sent');
  });

  it("clears a review of the project's own unit once the whole project is equal, and the next rename is sent", async () => {
    start(projOf(ID, [v0, sib0]));
    onServer = projOf(ID, [v0, sib0], '-n2');
    let out = await cycle(projOf(ID, [v0, sib0]));
    assert.deepEqual(out.result.review, [ID]);
    // The same rename here, and a step added to R here: sent, the review stays.
    out = await cycle(projOf(ID, [v1, sib0], '-n2'));
    assert.ok(getItem(store.getState(), ID), 'the review stays while the project differs');
    // The project is equal as a whole.
    out = await cycle(out.local);
    assert.equal(getItem(store.getState(), ID), null, 'the review is cleared');
    assert.equal(getBaseline(store.getState(), ID).agreedState.name, `proj-${ID}-n2`);

    out = await cycle({ ...out.local, name: `proj-${ID}-n3` });

    assert.deepEqual(out.result.conflicts, []);
    assert.equal(onServer.name, `proj-${ID}-n3`, 'the rename was sent');
  });

  it("keeps a conflict holding a deletion made here, and the recording deleted, once its project's rename is accepted", async () => {
    start(projOf(ID, [v0, sib0], ''));
    onServer = projOf(ID, [v1, sib0], '-n2');
    const out = await cycle(projOf(ID, [sib0]));
    assert.deepEqual(out.result.conflicts, [RR], 'deleted here, changed there');
    const accepted = acceptReview(store.getState(), [out.local], ID);
    assert.equal(accepted.ok, true);
    assert.equal(findRecording(accepted.projects[0], R), null, 'the recording stays deleted');

    await cycle(accepted.projects[0]);

    const item = getItem(store.getState(), RR);
    assert.ok(item, 'the conflict stays');
    assert.equal(item.local, null, 'it holds the deletion made here');
  });

  it('clears a conflict holding a deletion made here of a recording with no entry once it is gone from both sides', async () => {
    const OTHER = '018f0000-0000-7000-8000-000000000971';
    start(projOf(ID, [sib0]), (seed) => {
      upsertReview(seed, ID, projOf(ID, [sib0], '-offered'), FIXED_NOW);
      upsertConflict(seed, `${OTHER}:${R}`, null, v1, FIXED_NOW);
    });
    // R is new here and sent: this client keeps the version it sent, and R
    // has no entry.
    await cycle(projOf(ID, [v0, sib0]));
    assert.ok(store.getState().sentVersions?.[ID], 'a version of R is kept');
    // R is deleted here while another device changes it: a delete-vs-change
    // conflict holding the deletion made here.
    onServer = projOf(ID, [v1, sib0]);
    const out = await cycle(projOf(ID, [sib0]));
    assert.deepEqual(out.result.conflicts, [RR]);
    assert.equal(getItem(store.getState(), RR).local, null);
    assert.equal(entry(R), null, 'R has no entry');
    // R is then gone from the server too, and R2 differs.
    onServer = projOf(ID, [sib1]);

    await cycle(projOf(ID, [sib0]));

    assert.equal(getItem(store.getState(), RR), null, 'the conflict is cleared');
    assert.ok(getItem(store.getState(), ID), "the project's own review stays");
    assert.ok(getItem(store.getState(), `${OTHER}:${R}`), "another project's conflict stays");
  });

  it('keeps a conflict holding a version made here of a recording with no entry once it is gone from both sides', async () => {
    start(projOf(ID, [sib0]));
    // R is new on both sides with different content: a conflict with no entry.
    onServer = projOf(ID, [v1, sib0]);
    const out = await cycle(projOf(ID, [vX, sib0]));
    assert.deepEqual(out.result.conflicts, [RR]);
    // R is then gone from both sides, and R2 differs.
    onServer = projOf(ID, [sib1]);

    await cycle(projOf(ID, [sib0]));

    const item = getItem(store.getState(), RR);
    assert.ok(item, 'the conflict stays');
    assert.equal(
      digestRecording(item.local),
      digestRecording(vX),
      'it holds the version made here',
    );
  });

  it('settles the item of a recording gone from both sides as an equal pull does', async () => {
    const cases = [
      [
        'a review, the project differing elsewhere',
        (seed) => upsertReview(seed, RR, null, FIXED_NOW),
        [sib1],
        null,
      ],
      [
        'a review, the project equal',
        (seed) => upsertReview(seed, RR, v1, FIXED_NOW),
        [sib0],
        null,
      ],
      [
        'a conflict deleted here, the project differing elsewhere',
        (seed) => upsertConflict(seed, RR, null, v1, FIXED_NOW),
        [sib1],
        null,
      ],
      [
        'a conflict holding an edit here, the project differing elsewhere',
        (seed) => upsertConflict(seed, RR, vX, null, FIXED_NOW),
        [sib1],
        'stays',
      ],
      [
        'a conflict holding an edit here, the project equal',
        (seed) => upsertConflict(seed, RR, vX, null, FIXED_NOW),
        [sib0],
        'stays',
      ],
    ];
    for (const [what, seedFn, serverRecordings, outcome] of cases) {
      start(projOf(ID, [v0, sib0]), seedFn);
      onServer = projOf(ID, serverRecordings);

      await cycle(projOf(ID, [sib0]));

      if (outcome === 'stays') {
        assert.ok(getItem(store.getState(), RR), `${what}: the item stays`);
        assert.equal(entry(R), digestRecording(v0), `${what}: R keeps its entry`);
      } else {
        assert.equal(getItem(store.getState(), RR), null, `${what}: cleared`);
        assert.equal(entry(R), null, `${what}: R has no entry`);
      }
    }
  });

  it('leaves the review and the entry of a locked recording as they were while the whole project is equal', async () => {
    start(projOf(ID, [v0, sib0]), (seed) => upsertReview(seed, RR, v1, FIXED_NOW));
    onServer = projOf(ID, [v1, sib1]);

    await cycle(projOf(ID, [v1, sib1]), [R]);

    assert.ok(store.getState().reviews[RR], 'the review stays');
    assert.equal(entry(R), digestRecording(v0), 'R keeps its entry');
    assert.equal(entry(R2), digestRecording(sib1), 'R2 agreed');
  });

  it('keeps a conflict retaining another version of a recording, and its entry, while the whole project is equal', async () => {
    start(projOf(ID, [v0, sib0]), (seed) => upsertConflict(seed, RR, vX, v1, FIXED_NOW));
    onServer = projOf(ID, [v1, sib1]);

    await cycle(projOf(ID, [v1, sib1]));

    assert.ok(store.getState().conflicts[RR], 'the conflict stays');
    assert.equal(entry(R), digestRecording(v0), 'R keeps its entry');
    assert.equal(entry(R2), digestRecording(sib1), 'R2 agreed');
    const { result } = await cycle(projOf(ID, [v2, sib1]));
    assert.ok(result.conflicts.includes(RR), 'a later edit here is a conflict');
    assert.equal(digestRecording(getItem(store.getState(), RR).local), digestRecording(v2));
    assert.deepEqual(stepsOn(onServer, R), ['u1', 'u2'], 'the server keeps its version');
  });

  it("keeps a conflict retaining another version of the project's own unit, and its agreement, while the whole project is equal", async () => {
    const there = projOf(ID, [v0, sib1], '-there');
    start(projOf(ID, [v0, sib0]), (seed) =>
      upsertConflict(seed, ID, projOf(ID, [v0, sib0], '-here'), there, FIXED_NOW),
    );
    onServer = there;

    await cycle(structuredClone(there));

    assert.ok(store.getState().conflicts[ID], 'the conflict stays');
    const agreed = getBaseline(store.getState(), ID).agreedState;
    assert.equal(agreed.name, `proj-${ID}`, 'the agreed name stays');
    assert.equal(entry(R2), digestRecording(sib1), 'R2 agreed');
    const { result } = await cycle(projOf(ID, [v0, sib1], '-again'));
    assert.ok(result.conflicts.includes(ID), 'a later rename here is a conflict');
    assert.equal(getItem(store.getState(), ID).local.name, `proj-${ID}-again`);
    assert.equal(onServer.name, `proj-${ID}-there`, 'the server keeps its name');
  });

  it("keeps a recording conflict and its edit made here once its project's rename is accepted", async () => {
    const vA = recOf(R, 'r', [s(1), s(4)]);
    const vB = recOf(R, 'r', [s(1), s(5)]);
    start(projOf(ID, [v0, sib0]));
    onServer = projOf(ID, [vB, sib0], '-renamed');
    let out = await cycle(projOf(ID, [vA, sib0]));
    assert.deepEqual(out.result.review, [ID]);
    assert.deepEqual(out.result.conflicts, [RR]);
    const accepted = acceptReview(store.getState(), [out.local], ID);
    assert.equal(accepted.ok, true);
    assert.equal(
      digestRecording(findRecording(accepted.projects[0], R)),
      digestRecording(vA),
      'the edit stays here',
    );

    out = await cycle(accepted.projects[0]);

    const item = getItem(store.getState(), RR);
    assert.equal(digestRecording(item.local), digestRecording(vA), 'the conflict keeps the edit');
    // Keeping it: the resolved state retains both histories (SP-16).
    const keep = recOf(R, 'r', [s(1), s(4), s(5)]);
    const kept = resolveConflict(store.getState(), [out.local], RR, keep);
    assert.equal(kept.ok, true);
    assert.ok(stepsOn(kept.projects[0], R).includes('u4'), 'keeping it brings the edit back');
    await cycle(kept.projects[0]);
    assert.ok(stepsOn(onServer, R).includes('u4'), 'and it reaches the server');
  });

  it('keeps every dismissal of a project found equal as a whole; the declined versions served again stay unapplied', async () => {
    const declined = recOf(R, 'r', [s(1), s(2), s(6)]);
    const seedFn = (seed) => {
      upsertReview(seed, RR, v1, FIXED_NOW);
      recordDismissedIncoming(seed, RR, digestRecording(declined));
      recordDismissedIncoming(seed, `${ID}:${R2}`, DISMISSED_DELETION_DIGEST);
      setSettings(seed, { autoAcceptUpdates: true, autoAcceptDeletions: true });
    };
    start(projOf(ID, [v0, sib0]), seedFn);
    onServer = projOf(ID, [v1, sib0]);

    await cycle(projOf(ID, [v1, sib0]));

    const state = store.getState();
    assert.equal(getItem(state, RR), null, 'the review is cleared');
    assert.equal(state.dismissedIncoming[RR], digestRecording(declined), 'R: dismissal kept');
    assert.equal(state.dismissedIncoming[`${ID}:${R2}`], DISMISSED_DELETION_DIGEST, 'R2: kept');

    onServer = projOf(ID, [declined]);
    const { result, local } = await cycle(projOf(ID, [v1, sib0]));
    assert.deepEqual(result.autoAppliedUpdates, [], 'the declined update is not applied');
    assert.deepEqual(result.autoAppliedDeletions, [], 'the declined deletion is not applied');
    assert.deepEqual(stepsOn(local, R), ['u1', 'u2']);
    assert.ok(findRecording(local, R2), 'R2 stays here');
  });
});
