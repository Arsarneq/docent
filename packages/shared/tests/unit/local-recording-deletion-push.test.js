/**
 * local-recording-deletion-push.test.js: a recording deleted here, in a project
 * otherwise agreed with the server, is deleted on the server.
 *
 * A deletion here of a recording the server did not change is local work, and
 * it is pushed even when it is the project's only change (SP-13). When that
 * push succeeds, the server no longer holds the recording and the next sync
 * does not bring it back here. When it fails or halts, the recording stays
 * deleted here and the next sync pushes the deletion again (SP-10). A
 * recording new here, pushed, and deleted before a pull confirmed it is
 * compared with the versions this client sent, so it does not come back
 * either. While the server still holds it, a change there is a
 * delete-vs-change conflict.
 *
 * The same holds after the person keeps their version of a project another
 * client deleted on the server: the push writes the project as it is here,
 * and a recording deleted here is not taken from an older copy of the server's
 * version.
 *
 * The server here keeps what is pushed, unless a case makes one push fail.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync, buildPayloadForProject } from '../../sync-client.js';
import { createEmptySyncState, loadSyncState } from '../../sync-store.js';
import { advanceBaseline } from '../../sync-baseline.js';
import { resolveConflict } from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000001';
const OTHER_ID = '01900000-0000-7000-8000-000000000002';
const DELETED_ID = '01900000-0000-7000-8000-000000000003';
const NEW_ID = '01900000-0000-7000-8000-000000000004';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, agreed with the server, holding the recording kept and the one deleted here. */
const PROJECT = Object.freeze({
  project_id: PROJECT_ID,
  name: 'P',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [
    {
      recording_id: OTHER_ID,
      name: 'Other',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000a')],
    },
    {
      recording_id: DELETED_ID,
      name: 'Deleted here',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000b')],
    },
  ],
});

function makeResponse(status, body = null) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** The server's copy of each project, by id. */
let kept;

/**
 * How the next push fails, then cleared: a status it answers with and keeps
 * nothing, 'unreachable' (no answer, nothing kept), or 'answer-lost' (the
 * project is kept and the answer never arrives). Null for a push that succeeds.
 */
let nextPushFails = null;

/** True when the next read of a project fails, then cleared. */
let nextReadFails = false;

/** A server that holds P as agreed, and keeps what is pushed to it. */
function installAgreedServer() {
  const onServer = structuredClone(PROJECT);
  kept = new Map([[PROJECT_ID, buildPayloadForProject(onServer, STUB_SCHEMA)]]);
  nextPushFails = null;
  nextReadFails = false;
  globalThis.fetch = async (url, options) => {
    const id = decodeURIComponent(url.split('/').pop());
    if ((options?.method ?? 'GET') === 'PUT') {
      const failure = nextPushFails;
      nextPushFails = null;
      if (failure === 'unreachable') throw new TypeError('fetch failed');
      if (typeof failure === 'number') return makeResponse(failure, { error: 'failed' });
      kept.set(id, JSON.parse(options.body));
      if (failure === 'answer-lost') throw new TypeError('fetch failed');
      return makeResponse(200, { ok: true });
    }
    if (url.endsWith('/projects')) {
      return makeResponse(
        200,
        [...kept.values()].map((p) => ({ project_id: p.project.project_id, name: p.project.name })),
      );
    }
    if (nextReadFails) {
      nextReadFails = false;
      return makeResponse(500, { error: 'failed' });
    }
    return kept.has(id) ? makeResponse(200, kept.get(id)) : makeResponse(404);
  };
}

function makeStore(initial) {
  let saved = structuredClone(initial);
  return {
    async load() {
      return structuredClone(saved);
    },
    async save(state) {
      saved = structuredClone(state);
    },
    getState() {
      return saved;
    },
  };
}

const liveState = {
  isCaptureActive: () => false,
  getLockedRecordingIds: () => new Set(),
  recordingsWithPendingActions: () => new Set(),
};

function passValidator() {
  return true;
}
passValidator.errors = [];

/** P agreed with the server, Auto-accept off. */
function agreedStore() {
  const state = createEmptySyncState();
  advanceBaseline(state, PROJECT_ID, structuredClone(PROJECT));
  return makeStore(state);
}

function cycle(projects, store, locked = []) {
  const live = { ...liveState, getLockedRecordingIds: () => new Set(locked) };
  return sync('https://srv.test', null, projects, STUB_SCHEMA, passValidator, store, live);
}

/**
 * Agrees P with the server, has another client delete P on the server, applies
 * `change` here, and keeps the local version of the resulting conflict on P.
 * Returns the store and the projects after the resolution.
 */
async function keepProjectTheServerDeleted(change, beforeDeletion = async () => {}) {
  const store = makeStore(createEmptySyncState());
  let agreed = await cycle([structuredClone(PROJECT)], store);
  agreed = (await beforeDeletion(agreed, store)) ?? agreed;
  kept.clear();
  const local = structuredClone(agreed.projects);
  change(local[0]);
  const conflicted = await cycle(local, store);
  assert.deepEqual(conflicted.result.conflicts, [PROJECT_ID], 'the deletion meets the change');
  const state = store.getState();
  const resolved = resolveConflict(
    state,
    conflicted.projects,
    PROJECT_ID,
    structuredClone(local[0]),
  );
  assert.equal(resolved.ok, true, 'the person keeps their version');
  await store.save(state);
  return { store, projects: resolved.projects };
}

/** Each recording the server holds for P, as [id, name]. */
function serverRecordings() {
  return kept.get(PROJECT_ID).recordings.map((r) => [r.recording_id, r.name]);
}

/** The local copy of P. */
function localRecordingIds(projects) {
  return projects.find((p) => p.project_id === PROJECT_ID).recordings.map((r) => r.recording_id);
}

// Regression: #923 — a recording deleted here as the project's only change came back on the next sync.
describe("a recording deleted here, the project's only change", () => {
  it('regression_923_is_deleted_on_the_server_and_does_not_come_back', async () => {
    installAgreedServer();
    const store = agreedStore();
    const local = structuredClone(PROJECT);
    local.recordings = local.recordings.filter((r) => r.recording_id !== DELETED_ID);
    const first = await cycle([local], store);

    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID],
      'first sync: the deletion reaches the server',
    );

    const second = await cycle(first.projects, store);
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID],
      'second sync: it stays deleted here',
    );
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID],
      'second sync: it stays deleted on the server',
    );
  });
});

describe('a project kept here after the server deleted it', () => {
  it('is pushed without a recording deleted here, which does not come back', async () => {
    installAgreedServer();
    const store = makeStore(createEmptySyncState());
    const agreed = await cycle([structuredClone(PROJECT)], store);

    // Another client deletes P on the server; here the person deletes one
    // recording and edits the other, so the deletion meets a change.
    kept.clear();
    const local = structuredClone(agreed.projects);
    local[0].recordings = local[0].recordings.filter((r) => r.recording_id !== DELETED_ID);
    local[0].recordings[0].name = 'Other, edited here';
    const conflicted = await cycle(local, store);
    assert.deepEqual(conflicted.result.conflicts, [PROJECT_ID], 'the deletion meets the change');

    const state = store.getState();
    const keptHere = resolveConflict(
      state,
      conflicted.projects,
      PROJECT_ID,
      structuredClone(local[0]),
    );
    assert.equal(keptHere.ok, true, 'the person keeps their version');
    await store.save(state);
    const pushed = await cycle(keptHere.projects, store);

    assert.deepEqual(
      serverRecordings(),
      [[OTHER_ID, 'Other, edited here']],
      'the push writes the project as it is here',
    );
    const next = await cycle(pushed.projects, store);
    assert.deepEqual(
      localRecordingIds(next.projects),
      [OTHER_ID],
      'the deleted recording stays deleted',
    );
  });

  it('leaves out a recording whose review of a server change is still waiting', async () => {
    installAgreedServer();
    const reviewRef = `${PROJECT_ID}:${DELETED_ID}`;
    const { store, projects } = await keepProjectTheServerDeleted(
      (p) => {
        p.recordings[0].name = 'Other, edited here';
      },
      async (agreed, st) => {
        const changed = structuredClone(PROJECT);
        changed.recordings[1].name = 'Changed on the server';
        kept.set(PROJECT_ID, buildPayloadForProject(changed, STUB_SCHEMA));
        const offered = await cycle(agreed.projects, st);
        assert.deepEqual(offered.result.review, [reviewRef], 'the server change waits for review');
        return offered;
      },
    );
    const pushed = await cycle(projects, store);

    assert.deepEqual(
      serverRecordings(),
      [[OTHER_ID, 'Other, edited here']],
      'the reviewed recording stays out until its review is decided',
    );
    assert.ok(
      pushed.projects[0].recordings.some((r) => r.recording_id === DELETED_ID),
      'it stays here',
    );
    assert.ok(store.getState().reviews[reviewRef], 'its review still waits');
  });

  it('sends a recording that is open here at its local version', async () => {
    installAgreedServer();
    const { store, projects } = await keepProjectTheServerDeleted((p) => {
      p.recordings[0].name = 'Other, edited here';
      p.recordings[1].name = 'Edited here while open';
    });
    await cycle(projects, store, [DELETED_ID]);

    assert.deepEqual(
      serverRecordings(),
      [
        [OTHER_ID, 'Other, edited here'],
        [DELETED_ID, 'Edited here while open'],
      ],
      'with no pulled version and no baseline entry, the open recording goes as it is here',
    );
  });
});

/** Another client changes the named recording of P on the server. */
function changeOnTheServer(recording_id, name) {
  const payload = structuredClone(kept.get(PROJECT_ID));
  payload.recordings.find((r) => r.recording_id === recording_id).name = name;
  kept.set(PROJECT_ID, payload);
}

/** P as it is here with the named recording deleted. */
function withoutRecording(projects, recording_id) {
  const local = structuredClone(projects);
  const p = local.find((x) => x.project_id === PROJECT_ID);
  p.recordings = p.recordings.filter((r) => r.recording_id !== recording_id);
  return local;
}

/** P agreed with the server, with a recording new here added and pushed. */
async function pushNewRecording(store, locked = []) {
  const local = structuredClone(PROJECT);
  local.recordings.push({
    recording_id: NEW_ID,
    name: 'New here',
    created_at: '2026-01-02T00:00:00.000Z',
    steps: [step('01900000-0000-7000-8000-00000000000c')],
  });
  return cycle([local], store, locked);
}

// Regression: #928 — a recording deleted here came back when the push carrying the deletion failed.
describe('a recording deleted here whose push fails', () => {
  for (const [failure, kind] of [
    [500, 'a server error'],
    [404, 'a not-found answer'],
    ['unreachable', 'a network error'],
    [401, 'an authentication halt'],
  ]) {
    it(`regression_928_stays_deleted_after_${kind.replaceAll(' ', '_').replace('-', '_')}`, async () => {
      installAgreedServer();
      const store = agreedStore();
      nextPushFails = failure;
      const first = await cycle(withoutRecording([PROJECT], DELETED_ID), store);
      assert.deepEqual(
        serverRecordings().map(([id]) => id),
        [OTHER_ID, DELETED_ID],
        `first sync: the push fails with ${kind}`,
      );

      const second = await cycle(first.projects, store);
      assert.deepEqual(
        localRecordingIds(second.projects),
        [OTHER_ID],
        'second sync: it is not added back here',
      );
      assert.deepEqual(
        serverRecordings().map(([id]) => id),
        [OTHER_ID],
        'second sync: the deletion reaches the server',
      );

      const third = await cycle(second.projects, store);
      assert.deepEqual(
        localRecordingIds(third.projects),
        [OTHER_ID],
        'third sync: it stays deleted',
      );
    });
  }

  it('clears its baseline entry once the server no longer holds it either', async () => {
    installAgreedServer();
    const store = agreedStore();
    kept.set(
      PROJECT_ID,
      buildPayloadForProject(withoutRecording([PROJECT], DELETED_ID)[0], STUB_SCHEMA),
    );
    const local = withoutRecording([PROJECT], DELETED_ID);
    local[0].recordings[0].name = 'Other, edited here';
    await cycle(local, store);

    const entries = store.getState().baselines[PROJECT_ID].agreedState.recordings;
    assert.deepEqual(
      entries.map((r) => r.recording_id),
      [OTHER_ID],
      'deleted on both sides, it leaves the baseline',
    );
  });

  it('regression_928_is_a_conflict_when_the_server_changes_it_after_a_failed_push', async () => {
    installAgreedServer();
    const store = agreedStore();
    nextPushFails = 500;
    const first = await cycle(withoutRecording([PROJECT], DELETED_ID), store);
    changeOnTheServer(DELETED_ID, 'Changed on the server');

    const second = await cycle(first.projects, store);
    assert.deepEqual(
      second.result.conflicts,
      [`${PROJECT_ID}:${DELETED_ID}`],
      'the deletion here meets the change there',
    );
    assert.deepEqual(localRecordingIds(second.projects), [OTHER_ID], 'it is not added back here');
    assert.deepEqual(
      serverRecordings(),
      [
        [OTHER_ID, 'Other'],
        [DELETED_ID, 'Changed on the server'],
      ],
      'the server keeps the changed version while the conflict waits',
    );
  });
});

// Regression: #928 — a recording new here, pushed, and deleted before a pull confirmed it came back.
describe('a recording new here, pushed, and deleted before a pull confirmed it', () => {
  it('regression_928_is_deleted_on_the_server_and_does_not_come_back', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID, NEW_ID],
      'first sync: the new recording reaches the server',
    );

    const second = await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID, DELETED_ID],
      'second sync: it is not added back here',
    );
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID],
      'second sync: the deletion reaches the server',
    );

    const third = await cycle(second.projects, store);
    assert.deepEqual(
      localRecordingIds(third.projects),
      [OTHER_ID, DELETED_ID],
      'third sync: it stays deleted',
    );
  });

  it('regression_928_does_not_come_back_when_it_was_open_while_pushed', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store, [NEW_ID]);
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID, NEW_ID],
      'first sync: the open recording reaches the server as it is here',
    );

    const second = await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID, DELETED_ID],
      'second sync, after it is closed and deleted: it is not added back here',
    );
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID],
      'second sync: the deletion reaches the server',
    );
  });

  it("keeps no version of a recording open here that is sent at the server's version", async () => {
    installAgreedServer();
    const store = agreedStore();
    const theirs = {
      recording_id: NEW_ID,
      name: 'Added on another device',
      created_at: '2026-01-02T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000c')],
    };
    const onServer = structuredClone(PROJECT);
    onServer.recordings.push(theirs);
    kept.set(PROJECT_ID, buildPayloadForProject(onServer, STUB_SCHEMA));
    const local = structuredClone(PROJECT);
    local.recordings.push({ ...structuredClone(theirs), name: 'Imported here' });
    local.recordings[0].name = 'Other, edited here';
    const first = await cycle([local], store, [NEW_ID]);

    await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.ok(
      serverRecordings().some(([id, name]) => id === NEW_ID && name === 'Added on another device'),
      "the other device's recording stays on the server",
    );
  });

  it('regression_928_deleted_while_its_conflict_waits_stays_a_conflict', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);
    const sent = structuredClone(kept.get(PROJECT_ID));
    changeOnTheServer(NEW_ID, 'Changed on the server');
    const edited = structuredClone(first.projects);
    edited[0].recordings.find((r) => r.recording_id === NEW_ID).name = 'New here, edited';
    const conflicted = await cycle(edited, store);
    const ref = `${PROJECT_ID}:${NEW_ID}`;
    assert.deepEqual(conflicted.result.conflicts, [ref], 'the edit meets the change there');
    // The other device puts back the version this client sent.
    kept.set(PROJECT_ID, sent);

    const second = await cycle(withoutRecording(conflicted.projects, NEW_ID), store);
    assert.deepEqual(second.result.conflicts, [ref], 'the deletion waits as a conflict');
    assert.equal(store.getState().conflicts[ref].local, null, 'its local side is the deletion');
    assert.ok(
      serverRecordings().some(([id]) => id === NEW_ID),
      'the server keeps the recording until the conflict is resolved',
    );
  });

  it('regression_928_does_not_come_back_when_the_answer_to_its_push_was_lost', async () => {
    installAgreedServer();
    const store = agreedStore();
    nextPushFails = 'answer-lost';
    const first = await pushNewRecording(store);
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID, NEW_ID],
      'first sync: the server keeps the new recording, and the answer is lost',
    );

    const second = await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID, DELETED_ID],
      'second sync: it is not added back here',
    );
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID],
      'second sync: the deletion reaches the server',
    );
  });

  it('regression_928_new_here_is_a_conflict_when_the_server_changes_it_meanwhile', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);
    changeOnTheServer(NEW_ID, 'Changed on the server');

    const second = await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.deepEqual(
      second.result.conflicts,
      [`${PROJECT_ID}:${NEW_ID}`],
      'the deletion here meets the change there',
    );
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID, DELETED_ID],
      'it is not added back here',
    );
    assert.ok(
      serverRecordings().some(([id, name]) => id === NEW_ID && name === 'Changed on the server'),
      'the server keeps the changed version while the conflict waits',
    );
  });

  it('regression_928_keeps_the_sent_version_through_a_sync_that_did_not_read_the_project', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);

    nextReadFails = true;
    const unread = await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.deepEqual(unread.result.pulled, [], 'the pull does not read the project');

    const second = await cycle(unread.projects, store);
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID, DELETED_ID],
      'the next sync that reads it does not add it back here',
    );
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID],
      'and the deletion reaches the server',
    );
  });

  it('regression_928_forgets_a_sent_version_once_a_pull_settles_it', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);
    assert.deepEqual(
      Object.keys(store.getState().sentVersions[PROJECT_ID] ?? {}),
      [NEW_ID],
      'the version sent is kept for the recording with no baseline entry only',
    );

    // A push for other work while it is open, so no pull confirms it, sends the
    // same version.
    const edited = structuredClone(first.projects);
    edited[0].recordings[0].name = 'Other, edited here';
    const again = await cycle(edited, store, [NEW_ID]);
    assert.equal(
      store.getState().sentVersions[PROJECT_ID][NEW_ID].length,
      1,
      'the same version is kept once',
    );

    await cycle(again.projects, store);
    assert.deepEqual(
      store.getState().sentVersions,
      {},
      'forgotten once the recording enters the baseline',
    );

    installAgreedServer();
    const other = agreedStore();
    const pushed = await pushNewRecording(other);
    const deleted = await cycle(withoutRecording(pushed.projects, NEW_ID), other);
    await cycle(deleted.projects, other);
    assert.deepEqual(
      other.getState().sentVersions,
      {},
      'forgotten once a pull shows the server does not hold it',
    );
  });

  it('is deleted on the server when the server holds an older version this client sent', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);
    const edited = structuredClone(first.projects);
    edited[0].recordings.find((r) => r.recording_id === NEW_ID).name = 'Edit that failed';
    nextPushFails = 500;
    const failed = await cycle(edited, store);
    assert.ok(serverRecordings().some(([id, name]) => id === NEW_ID && name === 'New here'));

    const deleted = await cycle(withoutRecording(failed.projects, NEW_ID), store);
    assert.deepEqual(deleted.result.conflicts, [], 'no conflict');
    assert.deepEqual(localRecordingIds(deleted.projects), [OTHER_ID, DELETED_ID]);
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID],
      'the deletion reaches the server',
    );
  });

  it('reads a version stored in the single-version shape as one kept version', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);
    // The shape a client that kept one version per recording stored.
    const single = structuredClone(store.getState());
    single.sentVersions[PROJECT_ID][NEW_ID] = single.sentVersions[PROJECT_ID][NEW_ID][0];
    await store.save(single);

    const second = await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict');
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID, DELETED_ID],
      'it is not added back here',
    );
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID, DELETED_ID],
      'the deletion reaches the server',
    );
  });

  it('regression_928_a_stored_state_without_sent_versions_loads_with_none', async () => {
    const older = createEmptySyncState();
    delete older.sentVersions;
    const state = await loadSyncState(makeStore(older));
    assert.deepEqual(state.sentVersions, {}, 'an older state keeps no sent version');
  });

  it('reads a recording sent before versions were kept as new on the server once deleted here', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await pushNewRecording(store);
    // The state as a client that kept no sent versions stored it.
    const older = structuredClone(store.getState());
    delete older.sentVersions;
    await store.save(older);

    const second = await cycle(withoutRecording(first.projects, NEW_ID), store);
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID, DELETED_ID, NEW_ID],
      'it is added back here',
    );
    assert.ok(
      serverRecordings().some(([id]) => id === NEW_ID),
      'and the server keeps it',
    );
  });
});
