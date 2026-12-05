/**
 * new-recording-edit-push.test.js: a recording new here, edited before a pull
 * confirmed its push, is pushed as edited.
 *
 * A push records no agreement (SP-10), so a recording new here has no baseline
 * entry until a pull confirms it. The client keeps the versions it sends of such
 * a recording, and a pulled version equal to one of them means the server holds
 * a version this client sent: the recording is local work and is pushed
 * (SP-10), also when another device put that version back. A pulled version
 * this client did not send stays a conflict.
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
import { createEmptySyncState } from '../../sync-store.js';
import { advanceBaseline } from '../../sync-baseline.js';
import { resolveConflict } from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000001';
const OTHER_ID = '01900000-0000-7000-8000-000000000002';
const SECOND_ID = '01900000-0000-7000-8000-000000000003';
const NEW_ID = '01900000-0000-7000-8000-000000000004';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, agreed with the server, holding two recordings. */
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
      recording_id: SECOND_ID,
      name: 'Second',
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

/** A server that holds P as agreed, and keeps what is pushed to it. */
function installAgreedServer() {
  const onServer = structuredClone(PROJECT);
  kept = new Map([[PROJECT_ID, buildPayloadForProject(onServer, STUB_SCHEMA)]]);
  nextPushFails = null;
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

/** P with a recording new here added. */
function withNewRecording(projects = [PROJECT], name = 'New here') {
  const local = structuredClone(projects);
  local[0].recordings.push({
    recording_id: NEW_ID,
    name,
    created_at: '2026-01-02T00:00:00.000Z',
    steps: [step('01900000-0000-7000-8000-00000000000c')],
  });
  return local;
}

/** The projects with the new recording changed by `change`. */
function editNew(projects, change) {
  const local = structuredClone(projects);
  change(local[0].recordings.find((r) => r.recording_id === NEW_ID));
  return local;
}

/** The new recording as the server holds it. */
function newOnServer() {
  return kept.get(PROJECT_ID).recordings.find((r) => r.recording_id === NEW_ID);
}

const renamed = (name) => (r) => {
  r.name = name;
};

// Regression: #930 — a recording new here, edited before a pull confirmed its push, was a conflict with its own earlier version.
describe('a recording new here, edited before a pull confirmed its push', () => {
  it('regression_930_is_pushed_as_edited', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);

    const second = await cycle(editNew(first.projects, renamed('Edited here')), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own earlier version');
    assert.equal(newOnServer().name, 'Edited here', 'the edit reaches the server');

    const third = await cycle(second.projects, store);
    assert.deepEqual(third.result.conflicts, [], 'the next sync agrees');
  });

  it('regression_930_is_pushed_once_closed_when_it_was_edited_while_open', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store, [NEW_ID]);
    assert.ok(newOnServer(), 'created while open, it reaches the server');

    const withStep = editNew(first.projects, (r) => {
      r.steps.push({ ...step('01900000-0000-7000-8000-00000000000d'), step_number: 2 });
    });
    const whileOpen = await cycle(withStep, store, [NEW_ID]);
    assert.deepEqual(whileOpen.result.conflicts, [], 'while open: no conflict');
    assert.equal(newOnServer().steps.length, 1, 'while open: the server keeps its version');

    const closed = await cycle(whileOpen.projects, store);
    assert.deepEqual(closed.result.conflicts, [], 'once closed: no conflict');
    assert.equal(newOnServer().steps.length, 2, 'once closed: the added step reaches the server');
  });

  it('regression_930_is_pushed_when_the_push_of_an_earlier_edit_failed', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);

    nextPushFails = 500;
    const failed = await cycle(editNew(first.projects, renamed('Edit that failed')), store);
    assert.equal(newOnServer().name, 'New here', 'the server still holds the first version');

    const second = await cycle(editNew(failed.projects, renamed('Edited again')), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own first version');
    assert.equal(newOnServer().name, 'Edited again', 'the latest edit reaches the server');
  });

  it('regression_930_drops_the_versions_sent_before_the_one_the_server_holds', async () => {
    installAgreedServer();
    const store = agreedStore();
    // A server change to another recording waits for review, so the project
    // is not agreed whole; the new recording is open at the last pull, so no
    // pull confirms it and it gets no baseline entry.
    const first = await cycle(withNewRecording(), store);
    const changed = structuredClone(kept.get(PROJECT_ID));
    changed.recordings.find((r) => r.recording_id === OTHER_ID).name = 'Changed elsewhere';
    kept.set(PROJECT_ID, changed);

    const second = await cycle(editNew(first.projects, renamed('Edited here')), store);
    assert.equal(newOnServer().name, 'Edited here', 'the edit reaches the server');
    const third = await cycle(second.projects, store, [NEW_ID]);
    assert.deepEqual(third.result.conflicts, [], 'no conflict');
    assert.equal(
      store.getState().sentVersions[PROJECT_ID][NEW_ID].length,
      1,
      'only the version the server holds is kept',
    );
  });

  it('is pushed when the server holds a version sent after the first one kept', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);
    const second = await cycle(editNew(first.projects, renamed('Second version')), store);
    assert.equal(newOnServer().name, 'Second version');

    const third = await cycle(editNew(second.projects, renamed('Third version')), store);
    assert.deepEqual(third.result.conflicts, [], 'no conflict with its own second version');
    assert.equal(newOnServer().name, 'Third version', 'the latest edit reaches the server');
  });

  it('is pushed when another device put back a version this client sent', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);
    const sentFirst = structuredClone(kept.get(PROJECT_ID));
    const second = await cycle(editNew(first.projects, renamed('Second version')), store);
    assert.equal(newOnServer().name, 'Second version');

    // Another device puts back the first version this client sent.
    kept.set(PROJECT_ID, sentFirst);
    const third = await cycle(editNew(second.projects, renamed('Third version')), store);
    assert.deepEqual(third.result.conflicts, [], "read as this side's change");
    assert.equal(newOnServer().name, 'Third version', 'the edit reaches the server');
  });

  it('keeps at most the version the server holds and the newest one sent', async () => {
    installAgreedServer();
    const store = agreedStore();
    let projects = (await cycle(withNewRecording(), store)).projects;
    const keptCount = () => store.getState().sentVersions[PROJECT_ID][NEW_ID].length;

    for (const name of ['Refused 1', 'Refused 2', 'Refused 3']) {
      nextPushFails = 413;
      projects = (await cycle(editNew(projects, renamed(name)), store)).projects;
      assert.ok(keptCount() <= 2, `after "${name}": at most two versions kept`);
    }
    assert.equal(newOnServer().name, 'New here', 'the server still holds the first version');

    nextPushFails = 'answer-lost';
    projects = (await cycle(editNew(projects, renamed('Answer lost')), store)).projects;
    assert.equal(newOnServer().name, 'Answer lost', 'the push reached the server');
    assert.ok(keptCount() <= 2, 'still at most two versions kept');

    const next = await cycle(editNew(projects, renamed('Edited again')), store);
    assert.deepEqual(next.result.conflicts, [], 'no conflict with the newest version sent');
    assert.equal(newOnServer().name, 'Edited again', 'the edit reaches the server');
  });
});

describe('a recording with no baseline entry whose pulled version this client did not send', () => {
  it('stays a conflict when another device changed it after this client sent it', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);
    const changed = structuredClone(kept.get(PROJECT_ID));
    changed.recordings.find((r) => r.recording_id === NEW_ID).name = 'Changed elsewhere';
    kept.set(PROJECT_ID, changed);

    const second = await cycle(editNew(first.projects, renamed('Edited here')), store);
    assert.deepEqual(second.result.conflicts, [`${PROJECT_ID}:${NEW_ID}`], 'both sides moved');
    assert.equal(newOnServer().name, 'Changed elsewhere', 'the server keeps its version');
  });

  it('stays in its stored conflict when the server is back at a version this client sent', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);
    const sent = structuredClone(kept.get(PROJECT_ID));
    const changed = structuredClone(sent);
    changed.recordings.find((r) => r.recording_id === NEW_ID).name = 'Changed elsewhere';
    kept.set(PROJECT_ID, changed);
    const conflicted = await cycle(editNew(first.projects, renamed('Edited here')), store);
    const ref = `${PROJECT_ID}:${NEW_ID}`;
    assert.deepEqual(conflicted.result.conflicts, [ref], 'both sides moved');

    // The other device puts back the version this client sent.
    kept.set(PROJECT_ID, sent);
    const next = await cycle(conflicted.projects, store);
    assert.deepEqual(next.result.conflicts, [ref], 'the conflict still waits for the user');
    assert.equal(newOnServer().name, 'New here', 'the server keeps its version');
  });

  it('stays a conflict when both devices hold their own version of it', async () => {
    installAgreedServer();
    const store = agreedStore();
    const onServer = withNewRecording([PROJECT], 'Imported on another device');
    kept.set(PROJECT_ID, buildPayloadForProject(onServer[0], STUB_SCHEMA));

    const result = await cycle(withNewRecording([PROJECT], 'Imported here'), store);
    assert.deepEqual(result.result.conflicts, [`${PROJECT_ID}:${NEW_ID}`], 'never agreed');
    assert.equal(newOnServer().name, 'Imported on another device', 'the server keeps its version');
  });

  it('is a conflict once a resolution gave it a baseline entry, even at a version this client sent', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);
    const sent = structuredClone(kept.get(PROJECT_ID));
    const changed = structuredClone(sent);
    changed.recordings.find((r) => r.recording_id === NEW_ID).name = 'Changed elsewhere';
    kept.set(PROJECT_ID, changed);
    const local = editNew(first.projects, renamed('Edited here'));
    const conflicted = await cycle(local, store);
    const ref = `${PROJECT_ID}:${NEW_ID}`;
    assert.deepEqual(conflicted.result.conflicts, [ref]);

    // Keeping this side's version gives the recording a baseline entry at the
    // other device's version and drops the versions this client sent.
    const state = store.getState();
    const kept_ = local[0].recordings.find((r) => r.recording_id === NEW_ID);
    const resolved = resolveConflict(state, conflicted.projects, ref, structuredClone(kept_));
    assert.equal(resolved.ok, true);
    await store.save(state);

    // The other device puts back the version this client first sent.
    kept.set(PROJECT_ID, sent);
    const next = await cycle(resolved.projects, store);
    assert.deepEqual(next.result.conflicts, [ref], 'both sides moved from the baseline entry');
    assert.equal(newOnServer().name, 'New here', 'the server keeps its version');
  });

  it('stays a conflict when the stored state is from before versions were kept', async () => {
    installAgreedServer();
    const store = agreedStore();
    const first = await cycle(withNewRecording(), store);
    const older = structuredClone(store.getState());
    delete older.sentVersions;
    await store.save(older);

    const second = await cycle(editNew(first.projects, renamed('Edited here')), store);
    assert.deepEqual(second.result.conflicts, [`${PROJECT_ID}:${NEW_ID}`], 'no version to compare');
  });
});
