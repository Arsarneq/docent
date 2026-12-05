/**
 * project-deletion-decision.test.js: a decision that removes a whole project
 * leaves the projects list holding projects only, and no list a host holds
 * keeps a cycle from running.
 *
 * Accepting the server's deletion of a project removes the project here
 * (sync-protocol SP-16); the projects a decision returns are the host's
 * projects, which every later cycle reads (SP-6). The sequence is the one a
 * person meets: the server deletes a project while a recording of it is open
 * here, so the project is held whole (SP-7); once the recording is left, the
 * next cycle offers the deletion for review (SP-11), and the person accepts it.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync, CycleStopError } from '../../sync-client.js';
import {
  createEmptySyncState,
  loadSyncState,
  saveSyncState,
  setSettings,
  recordDismissedIncoming,
} from '../../sync-store.js';
import {
  acceptReview,
  declineReview,
  resolveConflict,
  DELETE_RESOLUTION,
} from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const P_ID = '01900000-0000-7000-8000-000000000301';
const R_ID = '01900000-0000-7000-8000-000000000302';
const Q_ID = '01900000-0000-7000-8000-000000000303';
const RQ_ID = '01900000-0000-7000-8000-000000000304';

const step = (uuid, n = 1) => ({ uuid, logical_id: uuid, step_number: n, deleted: false });
const recording = (recording_id, name, steps) => ({
  recording_id,
  name,
  created_at: '2026-01-01T00:00:00.000Z',
  steps,
});
const project = (project_id, name, recordings) => ({
  project_id,
  name,
  created_at: '2026-01-01T00:00:00.000Z',
  recordings,
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** The server's copy of each project, by id, and the ids of every push it took. */
let kept;
let pushes;

function installServer() {
  kept = new Map();
  pushes = [];
  globalThis.fetch = async (url, options) => {
    const method = options?.method ?? 'GET';
    const id = decodeURIComponent(url.split('/').pop());
    const reply = (status, body = null) => ({
      status,
      ok: status >= 200 && status < 300,
      json: async () => body,
    });
    if (method === 'PUT') {
      const body = JSON.parse(options.body);
      pushes.push(id);
      kept.set(id, body);
      return reply(200, { ok: true });
    }
    if (url.endsWith('/projects')) {
      return reply(
        200,
        [...kept.values()].map((p) => ({ project_id: p.project.project_id, name: p.project.name })),
      );
    }
    return kept.has(id) ? reply(200, structuredClone(kept.get(id))) : reply(404);
  };
}

function makeStore() {
  let saved = createEmptySyncState();
  return {
    async load() {
      return structuredClone(saved);
    },
    async save(state) {
      saved = structuredClone(state);
    },
  };
}

function passValidator() {
  return true;
}
passValidator.errors = [];

/** A host holding its projects the way a panel does. */
function makeHost(projects) {
  const host = { projects, locked: [] };
  host.live = {
    isCaptureActive: () => false,
    getLockedRecordingIds: () => new Set(host.locked),
    recordingsWithPendingActions: () => new Set(),
    readLocal: () => host.projects,
    adopt: (next) => {
      host.projects = next;
    },
  };
  return host;
}

async function runCycle(host, store) {
  const { result } = await sync(
    'https://srv.test',
    null,
    structuredClone(host.projects),
    STUB_SCHEMA,
    passValidator,
    store,
    host.live,
  );
  return result;
}

/** Take a decision as a host does: its projects and the sync state written together. */
async function decide(host, store, apply) {
  const state = await loadSyncState(store);
  const result = apply(state, host.projects);
  assert.equal(result.ok, true);
  host.projects = result.projects;
  await saveSyncState(store, state);
  return result;
}

/** P (R) and Q (RQ), each with one step, pushed and agreed with the server. */
async function agreedHost() {
  installServer();
  const store = makeStore();
  const host = makeHost([
    project(P_ID, 'P', [recording(R_ID, 'R', [step('01900000-0000-7000-8000-0000000003a1')])]),
    project(Q_ID, 'Q', [recording(RQ_ID, 'RQ', [step('01900000-0000-7000-8000-0000000003b1')])]),
  ]);
  await runCycle(host, store);
  await runCycle(host, store);
  pushes = [];
  return { host, store };
}

const ids = (projects) => projects.map((p) => (p === null ? null : p.project_id));

describe('accepting the server deletion of a project (SP-16)', () => {
  // Regression: #948 — accepting the review put null in the project's place.
  // The host kept that null, and every later cycle stopped on it.
  it('regression_948_a_project_deletion_held_by_its_open_recording_then_accepted_leaves_the_projects_only', async () => {
    const { host, store } = await agreedHost();
    kept.delete(P_ID);

    host.locked = [R_ID];
    const held = await runCycle(host, store);
    assert.equal(held.halted, false);
    assert.deepEqual(held.review, []);
    assert.deepEqual(ids(host.projects), [P_ID, Q_ID]);

    host.locked = [];
    const offered = await runCycle(host, store);
    assert.deepEqual(offered.review, [P_ID]);

    const result = await decide(host, store, (state, projects) =>
      acceptReview(state, projects, P_ID),
    );
    assert.deepEqual(ids(result.projects), [Q_ID]);

    const next = await runCycle(host, store);
    assert.equal(next.halted, false);
    assert.deepEqual(next.errors, []);
    assert.deepEqual(ids(host.projects), [Q_ID]);
    assert.equal(kept.has(P_ID), false);
  });

  it('a_project_deletion_declined_keeps_the_project_and_later_cycles_run', async () => {
    const { host, store } = await agreedHost();
    kept.delete(P_ID);
    const offered = await runCycle(host, store);
    assert.deepEqual(offered.review, [P_ID]);

    const result = await decide(host, store, (state, projects) =>
      declineReview(state, projects, P_ID),
    );
    assert.deepEqual(ids(result.projects), [P_ID, Q_ID]);

    const next = await runCycle(host, store);
    assert.equal(next.halted, false);
    assert.deepEqual(next.review, []);
    assert.deepEqual(ids(host.projects), [P_ID, Q_ID]);
  });

  it('a_project_deletion_conflict_resolved_by_its_deletion_leaves_the_projects_only', async () => {
    const { host, store } = await agreedHost();
    kept.delete(P_ID);
    // A change here makes the server's deletion a conflict.
    host.projects[0].name = 'P changed';
    const offered = await runCycle(host, store);
    assert.deepEqual(offered.conflicts, [P_ID]);

    const result = await decide(host, store, (state, projects) =>
      resolveConflict(state, projects, P_ID, DELETE_RESOLUTION),
    );
    assert.deepEqual(ids(result.projects), [Q_ID]);

    const next = await runCycle(host, store);
    assert.equal(next.halted, false);
    assert.deepEqual(ids(host.projects), [Q_ID]);
  });
});

describe('a host list that holds something other than a project', () => {
  // A list written by a version that put null in a removed project's place
  // stays readable: the cycle runs, reconciles the projects, and puts the
  // projects alone in place.
  it('a_cycle_runs_over_a_list_holding_a_null_left_where_a_project_was_removed', async () => {
    const { host, store } = await agreedHost();
    host.projects = [host.projects[0], null, host.projects[1]];

    const result = await runCycle(host, store);
    assert.equal(result.halted, false);
    assert.deepEqual(ids(host.projects), [P_ID, Q_ID]);
  });

  it('a_cycle_with_no_sync_state_runs_over_such_a_list_and_returns_the_projects_alone', async () => {
    installServer();
    const P = project(P_ID, 'P', [
      recording(R_ID, 'R', [step('01900000-0000-7000-8000-0000000003a1')]),
    ]);
    const { result, projects } = await sync(
      'https://srv.test',
      null,
      [P, null],
      STUB_SCHEMA,
      passValidator,
    );
    assert.equal(result.halted, false);
    assert.deepEqual(ids(projects), [P_ID]);
  });
});

/** What the sync state keeps of project `id`'s units, other than its baseline and snapshot. */
async function itemsOf(store, id) {
  const state = await loadSyncState(store);
  const of = (map) => Object.keys(map ?? {}).filter((key) => key.split(':')[0] === id);
  return {
    reviews: of(state.reviews),
    conflicts: of(state.conflicts),
    dismissedIncoming: of(state.dismissedIncoming),
    sentVersions: of(state.sentVersions),
  };
}
const NONE = { reviews: [], conflicts: [], dismissedIncoming: [], sentVersions: [] };

/**
 * Another client renames R on the server: a review of R, left pending here,
 * beside the dismissal of a version of R declined earlier.
 */
async function pendingRecordingReview(host, store) {
  kept.get(P_ID).recordings[0].name = 'Renamed elsewhere';
  const result = await runCycle(host, store);
  assert.deepEqual(result.review, [`${P_ID}:${R_ID}`]);
  const state = await loadSyncState(store);
  recordDismissedIncoming(state, `${P_ID}:${R_ID}`, 'a version declined earlier');
  await saveSyncState(store, state);
  return structuredClone(kept.get(P_ID));
}

// An outcome that removes a whole project here settles every unit of it: no
// review, conflict, dismissal or kept version of its recordings stays behind
// to defer them when the project comes back (sync-protocol SP-16).
describe('removing a whole project settles every unit of it', () => {
  it('regression_948_accepting_its_server_deletion_leaves_no_item_of_its_recordings', async () => {
    const { host, store } = await agreedHost();
    const before = await pendingRecordingReview(host, store);
    kept.delete(P_ID);
    assert.deepEqual((await runCycle(host, store)).review, [P_ID]);

    await decide(host, store, (state, projects) => acceptReview(state, projects, P_ID));
    assert.deepEqual(await itemsOf(store, P_ID), NONE);

    // Another device puts P back as it was; it comes back here as new, and a
    // step added to R here is sent.
    before.recordings[0].name = 'R';
    kept.set(P_ID, before);
    const back = await runCycle(host, store);
    assert.deepEqual(back.review, []);
    host.projects
      .find((p) => p.project_id === P_ID)
      .recordings[0].steps.push(step('01900000-0000-7000-8000-0000000003c1', 2));
    await runCycle(host, store);
    assert.equal(kept.get(P_ID).recordings[0].steps.length, 2);
  });

  it('regression_948_resolving_its_deletion_conflict_by_the_deletion_leaves_no_item_of_its_recordings', async () => {
    const { host, store } = await agreedHost();
    await pendingRecordingReview(host, store);
    kept.delete(P_ID);
    host.projects[0].name = 'P changed';
    assert.deepEqual((await runCycle(host, store)).conflicts, [P_ID]);

    await decide(host, store, (state, projects) =>
      resolveConflict(state, projects, P_ID, DELETE_RESOLUTION),
    );
    assert.deepEqual(await itemsOf(store, P_ID), NONE);
  });

  it('regression_948_auto_accepting_its_server_deletion_leaves_no_item_of_its_recordings', async () => {
    const { host, store } = await agreedHost();
    await pendingRecordingReview(host, store);
    const state = await loadSyncState(store);
    setSettings(state, { autoAcceptDeletions: true });
    await saveSyncState(store, state);
    kept.delete(P_ID);

    const result = await runCycle(host, store);
    assert.deepEqual(result.autoAppliedDeletions, [P_ID]);
    assert.deepEqual(ids(host.projects), [Q_ID]);
    assert.deepEqual(await itemsOf(store, P_ID), NONE);
  });
  // A project deleted here while the server changed one of its recordings is
  // a delete-vs-change conflict (SP-11), so it is settled through the
  // conflict's resolution: kept deleted, nothing of it stays, and it comes back
  // as new from the server, which keeps it (SP-13).
  it('a_project_deleted_here_with_a_recording_review_pending_is_settled_through_its_conflict', async () => {
    const { host, store } = await agreedHost();
    await pendingRecordingReview(host, store);
    host.projects = host.projects.filter((p) => p.project_id !== P_ID);
    assert.deepEqual((await runCycle(host, store)).conflicts, [P_ID]);

    await decide(host, store, (state, projects) =>
      resolveConflict(state, projects, P_ID, DELETE_RESOLUTION),
    );
    assert.deepEqual(await itemsOf(store, P_ID), NONE);
    // The first cycle reads the deletion here; the next adds P back as new.
    await runCycle(host, store);
    assert.deepEqual(ids(host.projects), [Q_ID]);
    const back = await runCycle(host, store);
    assert.deepEqual(back.review, []);
    assert.deepEqual(ids(host.projects).sort(), [P_ID, Q_ID].sort());
    assert.deepEqual(await itemsOf(store, P_ID), NONE);
  });
});

// A cycle that stops in its reconcile step changes nothing (SP-19) and writes
// to the console what stopped it: the error's kind, its message where the
// message is one that names no content, and where in the code it was thrown.
describe('a cycle that stops says why on the console', () => {
  async function stoppedCycle(failure) {
    installServer();
    const store = makeStore();
    const host = makeHost([
      project(P_ID, 'Secret project', [
        recording(R_ID, 'Secret recording', [step('01900000-0000-7000-8000-0000000003a1')]),
      ]),
    ]);
    host.live.holdStep = async () => {
      throw failure;
    };
    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.map(String).join(' '));
    try {
      const result = await runCycle(host, store);
      assert.equal(result.haltReason, 'internal-error');
    } finally {
      console.error = original;
    }
    return logged.join('\n');
  }

  it('logs_a_storage_quota_failure_with_its_message_and_where_it_was_thrown', async () => {
    const text = await stoppedCycle(new Error('Resource::kQuotaBytes quota exceeded'));
    assert.match(text, /\[Docent\] The sync stopped and changed nothing/);
    assert.match(text, /Error: Resource::kQuotaBytes quota exceeded/);
    assert.match(text, /\n\s+at /);
  });

  it('logs_a_read_of_a_missing_value_without_the_key_it_read', async () => {
    const text = await stoppedCycle(
      new TypeError("Cannot read properties of null (reading 'SecretKey')"),
    );
    assert.match(text, /^TypeError: Cannot read properties of null$/m);
    assert.doesNotMatch(text, /SecretKey/);
  });

  it('logs_a_value_that_is_not_a_function_or_not_iterable_without_naming_it', async () => {
    const text = [
      await stoppedCycle(new TypeError('SecretName is not a function')),
      await stoppedCycle(new TypeError('SecretList is not iterable')),
    ].join('\n');
    assert.match(text, /^TypeError: a value is not a function$/m);
    assert.match(text, /^TypeError: a value is not iterable$/m);
    assert.doesNotMatch(text, /Secret/);
  });

  it('withholds_a_message_that_holds_the_word_quota_among_other_text', async () => {
    const text = await stoppedCycle(new Error('Secret quota notes'));
    assert.match(text, /Error \(message withheld\)/);
    assert.doesNotMatch(text, /Secret/);
  });

  it('prints_no_line_of_a_withheld_message_that_reads_as_a_frame', async () => {
    const text = await stoppedCycle(new Error('Secret project\n    at Secret recording'));
    assert.match(text, /Error \(message withheld\)/);
    assert.doesNotMatch(text, /Secret/);
    assert.match(text, /\n\s+at /, 'the frames where it was thrown are still printed');
  });

  it('withholds_any_other_message_as_it_could_name_what_the_person_wrote', async () => {
    const text = await stoppedCycle(new Error('Secret project'));
    assert.match(text, /\[Docent\] The sync stopped and changed nothing/);
    assert.match(text, /Error \(message withheld\)/);
    assert.doesNotMatch(text, /Secret/);
  });

  it('logs_the_fixed_message_of_a_stop_its_host_states_itself', async () => {
    const text = await stoppedCycle(new CycleStopError('An open panel did not report its view'));
    assert.match(text, /CycleStopError: An open panel did not report its view/);
    assert.doesNotMatch(text, /withheld/);
    assert.match(text, /\n\s+at /, 'with the frames where it was thrown');
  });
});

// A list an earlier version stored can hold null among a project's
// recordings too; it is no recording, and the cycle runs over the rest.
describe('a project whose recordings hold something other than a recording', () => {
  it('a_cycle_runs_over_a_project_whose_recordings_hold_null', async () => {
    const { host, store } = await agreedHost();
    host.projects[0].recordings.push(null);

    const result = await runCycle(host, store);
    assert.equal(result.halted, false);
    assert.deepEqual(
      host.projects[0].recordings.map((r) => r.recording_id),
      [R_ID],
    );
  });
});
