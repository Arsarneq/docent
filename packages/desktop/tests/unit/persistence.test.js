/**
 * Session persistence round-trip
 *
 * For any valid session state (projects with recordings, steps, and
 * settings), serializing the state to JSON and deserializing it back
 * SHALL produce a state equivalent to the original.
 *
 * This tests the pure serialization/deserialization logic, not the
 * Tauri invoke calls.
 *
 * Session persistence round-trip
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  serializeState,
  deserializeState,
  createSessionSyncStore,
  loadSessionState,
} from '../../src/persistence.js';

// ─── Arbitraries ──────────────────────────────────────────────────────────────

/** Generate a UUIDv7-like string */
const hexChar = fc.constantFrom(...'0123456789abcdef'.split(''));
const arbUuid = fc
  .tuple(
    fc.array(hexChar, { minLength: 8, maxLength: 8 }),
    fc.array(hexChar, { minLength: 4, maxLength: 4 }),
    fc.array(hexChar, { minLength: 3, maxLength: 3 }),
    fc.constantFrom('8', '9', 'a', 'b'),
    fc.array(hexChar, { minLength: 3, maxLength: 3 }),
    fc.array(hexChar, { minLength: 12, maxLength: 12 }),
  )
  .map(
    ([a, b, c, variant, d, e]) =>
      `${a.join('')}-${b.join('')}-7${c.join('')}-${variant}${d.join('')}-${e.join('')}`,
  );

/** Generate an ISO 8601 timestamp */
const arbTimestamp = fc
  .integer({
    min: new Date('2020-01-01').getTime(),
    max: new Date('2030-12-31').getTime(),
  })
  .map((ms) => new Date(ms).toISOString());

/** Generate a single action object */
const arbAction = fc.record({
  type: fc.constantFrom('click', 'type', 'key', 'focus', 'scroll', 'context_switch'),
  timestamp: fc.integer({ min: 1000000000000, max: 9999999999999 }),
  context_id: fc.oneof(fc.integer({ min: 1, max: 100000 }), fc.constant(null)),
  capture_mode: fc.constantFrom('dom', 'accessibility', 'coordinate'),
  frame_src: fc.constant(null),
});

/** Generate a step record (narration mode) */
const arbNarrationStep = fc.record({
  uuid: arbUuid,
  logical_id: arbUuid,
  step_number: fc.integer({ min: 1, max: 100 }),
  created_at: arbTimestamp,
  narration: fc.string({ minLength: 1, maxLength: 200 }),
  narration_source: fc.constant('typed'),
  actions: fc.array(arbAction, { minLength: 0, maxLength: 5 }),
  deleted: fc.boolean(),
});

/** Generate a step record (simple mode) */
const arbSimpleStep = fc.record({
  uuid: arbUuid,
  logical_id: arbUuid,
  step_number: fc.integer({ min: 1, max: 100 }),
  created_at: arbTimestamp,
  step_type: fc.constantFrom('action', 'validation'),
  expect: fc.option(fc.constantFrom('present', 'absent'), { nil: undefined }),
  actions: fc.array(arbAction, { minLength: 0, maxLength: 5 }),
  deleted: fc.boolean(),
});

/** Generate a step record (either mode) */
const arbStep = fc.oneof(arbNarrationStep, arbSimpleStep);

/** Generate a metadata object */
const arbMetadata = fc.option(
  fc.dictionary(
    fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
    fc.oneof(
      fc.string({ minLength: 1, maxLength: 50 }),
      fc.array(fc.string({ minLength: 1, maxLength: 20 }), { minLength: 1, maxLength: 5 }),
    ),
    { minKeys: 1, maxKeys: 5 },
  ),
  { nil: undefined },
);

/** Generate a recording */
const arbRecording = fc.record({
  recording_id: arbUuid,
  name: fc.string({ minLength: 1, maxLength: 100 }),
  created_at: arbTimestamp,
  steps: fc.array(arbStep, { minLength: 0, maxLength: 5 }),
  metadata: arbMetadata,
});

/** Generate a project */
const arbProject = fc.record({
  project_id: arbUuid,
  name: fc.string({ minLength: 1, maxLength: 100 }),
  created_at: arbTimestamp,
  recordings: fc.array(arbRecording, { minLength: 0, maxLength: 3 }),
  metadata: arbMetadata,
});

/** Generate settings */
const arbSettings = fc.record({
  endpointUrl: fc.oneof(fc.constant(null), fc.webUrl()),
  apiKey: fc.oneof(fc.constant(null), fc.string({ minLength: 1, maxLength: 100 })),
  theme: fc.constantFrom('auto', 'light', 'dark'),
  selfCaptureExclusion: fc.boolean(),
});

/** Generate a full session state */
const arbSessionState = fc.record({
  projects: fc.array(arbProject, { minLength: 0, maxLength: 3 }),
  activeProjectId: fc.oneof(fc.constant(null), arbUuid),
  activeRecordingId: fc.oneof(fc.constant(null), arbUuid),
  settings: arbSettings,
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Normalize an object to use standard prototypes (fast-check's fc.record
 * creates objects with null prototype, while JSON.parse creates regular
 * objects). We normalize by round-tripping through JSON so both sides
 * have the same prototype chain for deepStrictEqual comparison.
 */
function normalize(obj) {
  return JSON.parse(JSON.stringify(obj));
}

// ─── Property tests ───────────────────────────────────────────────────────────

describe('Session persistence round-trip', () => {
  it('serializing and deserializing session state produces equivalent state', async () => {
    await fc.assert(
      fc.property(arbSessionState, (state) => {
        // Normalize the generated state to use standard prototypes
        const normalizedState = normalize(state);
        const json = serializeState(normalizedState);
        const restored = deserializeState(json);

        assert.notStrictEqual(restored, null, 'Deserialization should not return null');
        assert.deepStrictEqual(
          restored,
          normalizedState,
          'Round-tripped state should be deeply equal to original',
        );
      }),
      { numRuns: 100 },
    );
  });

  it('round-trip preserves all project, recording, and step data', async () => {
    await fc.assert(
      fc.property(arbSessionState, (state) => {
        const normalizedState = normalize(state);
        const json = serializeState(normalizedState);
        const restored = deserializeState(json);

        // Verify structural integrity
        assert.strictEqual(restored.projects.length, normalizedState.projects.length);

        for (let i = 0; i < normalizedState.projects.length; i++) {
          const orig = normalizedState.projects[i];
          const rest = restored.projects[i];

          assert.strictEqual(rest.project_id, orig.project_id);
          assert.strictEqual(rest.name, orig.name);
          assert.strictEqual(rest.created_at, orig.created_at);
          assert.strictEqual(rest.recordings.length, orig.recordings.length);

          for (let j = 0; j < orig.recordings.length; j++) {
            const origRec = orig.recordings[j];
            const restRec = rest.recordings[j];

            assert.strictEqual(restRec.recording_id, origRec.recording_id);
            assert.strictEqual(restRec.name, origRec.name);
            assert.strictEqual(restRec.steps.length, origRec.steps.length);

            for (let k = 0; k < origRec.steps.length; k++) {
              assert.strictEqual(restRec.steps[k].uuid, origRec.steps[k].uuid);
              assert.strictEqual(restRec.steps[k].narration, origRec.steps[k].narration);
              assert.strictEqual(restRec.steps[k].deleted, origRec.steps[k].deleted);
              assert.strictEqual(restRec.steps[k].actions.length, origRec.steps[k].actions.length);
            }
          }
        }

        // Verify settings
        assert.deepStrictEqual(restored.settings, normalizedState.settings);
      }),
      { numRuns: 100 },
    );
  });

  it('corrupted JSON returns null from deserializeState', async () => {
    await fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 100 }).filter((s) => {
          try {
            JSON.parse(s);
            return false;
          } catch {
            return true;
          }
        }),
        (corruptedJson) => {
          const result = deserializeState(corruptedJson);
          assert.strictEqual(result, null, 'Corrupted JSON should return null');
        },
      ),
      { numRuns: 100 },
    );
  });

  it('metadata on projects round-trips through serialize/deserialize', async () => {
    await fc.assert(
      fc.property(arbSessionState, (state) => {
        const normalizedState = normalize(state);
        const json = serializeState(normalizedState);
        const restored = deserializeState(json);

        for (let i = 0; i < normalizedState.projects.length; i++) {
          const orig = normalizedState.projects[i];
          const rest = restored.projects[i];
          assert.deepStrictEqual(
            rest.metadata,
            orig.metadata,
            `Project "${orig.name}" metadata mismatch`,
          );
        }
      }),
      { numRuns: 100 },
    );
  });

  it('metadata on recordings round-trips through serialize/deserialize', async () => {
    await fc.assert(
      fc.property(arbSessionState, (state) => {
        const normalizedState = normalize(state);
        const json = serializeState(normalizedState);
        const restored = deserializeState(json);

        for (const project of normalizedState.projects) {
          const restoredProject = restored.projects.find(
            (p) => p.project_id === project.project_id,
          );
          for (let j = 0; j < project.recordings.length; j++) {
            const origRec = project.recordings[j];
            const restRec = restoredProject.recordings[j];
            assert.deepStrictEqual(
              restRec.metadata,
              origRec.metadata,
              `Recording "${origRec.name}" metadata mismatch`,
            );
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it('metadata with array values preserves array structure', () => {
    const state = {
      projects: [
        {
          project_id: '019e0000-0000-7000-8000-000000000001',
          name: 'Test',
          created_at: '2026-01-01T00:00:00.000Z',
          metadata: { tags: ['smoke', 'login', 'critical'], ticket: 'PROJ-123' },
          recordings: [
            {
              recording_id: '019e0000-0000-7000-8000-000000000002',
              name: 'Flow',
              created_at: '2026-01-01T00:00:00.000Z',
              metadata: { env: ['staging', 'prod'] },
              steps: [],
            },
          ],
        },
      ],
      settings: { endpointUrl: null, apiKey: null, theme: 'auto', selfCaptureExclusion: true },
    };

    const json = serializeState(state);
    const restored = deserializeState(json);

    assert.deepStrictEqual(restored.projects[0].metadata, {
      tags: ['smoke', 'login', 'critical'],
      ticket: 'PROJ-123',
    });
    assert.deepStrictEqual(restored.projects[0].recordings[0].metadata, {
      env: ['staging', 'prod'],
    });
    assert.ok(Array.isArray(restored.projects[0].metadata.tags), 'tags should be an array');
    assert.ok(
      Array.isArray(restored.projects[0].recordings[0].metadata.env),
      'env should be an array',
    );
  });
});

// ─── The sync-state store ─────────────────────────────────────────────────────

describe('the sync-state store over the session state', () => {
  // Regression: #910 — the store handed out the state the session holds, so a
  // sync cycle that stopped partway left its changes in the session state.
  it('regression_910_hands_out_a_copy_so_a_change_reaches_the_session_only_when_saved', async () => {
    const session = { projects: [], syncState: { baselines: { a: 1 } } };
    let persisted = 0;
    const store = createSessionSyncStore(
      () => session,
      async () => {
        persisted += 1;
      },
    );

    const loaded = await store.load();
    loaded.baselines.a = 2;
    assert.deepEqual(session.syncState, { baselines: { a: 1 } }, 'unchanged until saved');

    await store.save(loaded);
    assert.equal(session.syncState.baselines.a, 2, 'saved');
    assert.equal(persisted, 1, 'the session is written once');
  });

  // Regression (no issue): a sync whose state persist failed went on as if it
  // held (sync-protocol SP-19), and the session kept the unsaved sync state, so
  // the next save of anything else wrote it after all.
  it('regression_noissue_a_failed_save_rejects_and_leaves_the_session_as_it_was', async () => {
    const session = { projects: [], syncState: { baselines: { a: 1 } } };
    const store = createSessionSyncStore(
      () => session,
      async () => {
        throw new Error('disk full');
      },
    );

    await assert.rejects(store.save({ baselines: { a: 2 } }), /disk full/);
    assert.deepEqual(session.syncState, { baselines: { a: 1 } });
  });

  it('regression_noissue_a_failed_first_save_leaves_the_session_without_sync_state', async () => {
    const session = { projects: [] };
    const store = createSessionSyncStore(
      () => session,
      async () => {
        throw new Error('disk full');
      },
    );

    await assert.rejects(store.save({ baselines: { a: 2 } }), /disk full/);
    assert.equal(Object.prototype.hasOwnProperty.call(session, 'syncState'), false);
  });

  it('hands out an empty state when none is held', async () => {
    const store = createSessionSyncStore(
      () => ({ projects: [] }),
      async () => {},
    );
    assert.deepEqual(await store.load(), {});
  });
});

// ─── A session file with null in a project's place ────────────────────────────

describe('a session file holding null where a project was removed', () => {
  // Regression: #948 — accepting the server's deletion of a project saved null
  // in its place, and the panel and every later sync stopped on it.
  it('keeps a projects value that is no list as it is, not an empty list', async () => {
    const { state } = await loadSessionState(async () =>
      JSON.stringify({ projects: { kept: 'as it was' } }),
    );
    assert.deepEqual(state.projects, { kept: 'as it was' });
  });

  it('regression_948_loads_the_projects_alone', async () => {
    const P = {
      project_id: 'p',
      name: 'P',
      created_at: '2026-01-01T00:00:00.000Z',
      recordings: [],
    };
    const Q = { ...P, project_id: 'q', name: 'Q' };
    const { state, problem } = await loadSessionState(async () =>
      JSON.stringify({ projects: [P, null, Q] }),
    );
    assert.equal(problem, null);
    assert.deepEqual(
      state.projects.map((p) => p.project_id),
      ['p', 'q'],
    );
  });
});
