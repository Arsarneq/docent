/**
 * project-review-decision.test.js: accepting or declining a review of a
 * project's own name and metadata decides those fields alone (sync-protocol
 * SP-10, SP-18): every recording keeps its local version, its baseline entry,
 * its own review, conflict or dismissal and its kept versions, and a recording
 * here that the review's copy lacks stays. A review of a project the server
 * deleted is decided whole.
 *
 * Each case runs the shared sync cycle against an in-memory server that keeps
 * what is pushed, and decides the review with the shared functions both panels
 * call.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync } from '../../sync-client.js';
import { acceptReview, declineReview } from '../../conflict-resolution.js';
import {
  createEmptySyncState,
  getItem,
  recordDismissedIncoming,
  setSettings,
} from '../../sync-store.js';
import { advanceBaseline, getBaseline, getRecordingBaselineDigests } from '../../sync-baseline.js';
import { digestProject, digestRecording } from '../../sync-digest.js';
import { stampFromSchema } from '../../lib/format-stamp.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const SERVER = 'https://srv.test';
const STAMP = stampFromSchema(STUB_SCHEMA);
const C = '2026-01-01T00:00:00.000Z';
const ID = '018f0000-0000-7000-8000-000000000977';
const rid = (n) => `018f0000-0000-7000-8000-0000000009${n}`;
const s = (n) => ({ uuid: `u${n}`, logical_id: `l${n}`, step_number: n, deleted: false });
const rec = (n, steps) => ({
  recording_id: rid(n),
  name: `rec-${n}`,
  created_at: C,
  steps: steps.map(s),
});
const proj = (recordings, name = 'p') => ({
  project_id: ID,
  name: `${name}`,
  created_at: C,
  recordings,
});
const ref = (n) => `${ID}:${rid(n)}`;

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

let onServer;
let store;

/** A server that keeps what is pushed. */
function installServer() {
  const resp = (status, body) => ({ status, ok: status < 300, json: async () => body });
  globalThis.fetch = async (url, options) => {
    if ((options?.method ?? 'GET') === 'PUT') {
      const body = JSON.parse(options.body);
      onServer = { ...body.project, recordings: body.recordings };
      return resp(200, { ok: true });
    }
    if (url.endsWith('/projects')) return resp(200, [{ project_id: ID, name: onServer.name }]);
    return resp(200, {
      docent_format: { ...STAMP },
      project: { project_id: ID, name: onServer.name, created_at: onServer.created_at },
      recordings: onServer.recordings,
    });
  };
}

/** Start agreed on `agreed`, with `seedFn` applied to the sync state. */
function start(agreed, seedFn = () => {}) {
  let saved = createEmptySyncState();
  advanceBaseline(saved, ID, structuredClone(agreed), () => 0);
  seedFn(saved);
  store = {
    load: async () => saved,
    save: async (next) => {
      saved = next;
    },
    getState: () => saved,
  };
  onServer = structuredClone(agreed);
  installServer();
}

/** One cycle of `local`, with `locked` recording ids open. */
async function cycle(local, locked = []) {
  const live = {
    isCaptureActive: () => false,
    getLockedRecordingIds: () => new Set(locked.map(rid)),
    recordingsWithPendingActions: () => new Set(),
  };
  const out = await sync(SERVER, null, [local], STUB_SCHEMA, () => true, store, live);
  return { result: out.result, local: out.projects[0] };
}

const recordingOf = (project, n) =>
  project.recordings.find((r) => r && r.recording_id === rid(n)) ?? null;
const stepsOf = (project, n) => recordingOf(project, n).steps.map((x) => x.uuid);
const entries = () => getRecordingBaselineDigests(getBaseline(store.getState(), ID));

// Regression: #977 — accepting a review of a project's name replaced a
// recording that had its own stored conflict with the server's version and
// moved its entry there, so a later edit to it was neither sent nor reported.
describe('accepting a review of a project’s own name and metadata', () => {
  it('regression_977_a_recording_with_its_own_conflict_keeps_its_version_and_a_later_edit_is_surfaced', async () => {
    const sib = rec('b2', [11]);
    start(proj([rec('b1', [1]), sib]));
    onServer = proj([rec('b1', [1, 5]), sib], 'p-renamed');
    let out = await cycle(proj([rec('b1', [1, 4]), sib]));
    assert.deepEqual(out.result.review, [ID]);
    assert.deepEqual(out.result.conflicts, [ref('b1')]);

    const accepted = acceptReview(store.getState(), [out.local], ID);

    assert.equal(accepted.ok, true);
    const here = accepted.projects[0];
    assert.equal(here.name, 'p-renamed', 'the name is adopted');
    assert.deepEqual(stepsOf(here, 'b1'), ['u1', 'u4'], 'R keeps the version made here');
    assert.equal(entries().get(rid('b1')), digestRecording(rec('b1', [1])), 'R keeps its entry');
    assert.ok(getItem(store.getState(), ref('b1')), 'R keeps its conflict');

    out = await cycle(here);
    assert.ok(out.result.conflicts.includes(ref('b1')), 'the conflict is still reported');
    const edited = structuredClone(out.local);
    recordingOf(edited, 'b1').steps.push(s(6));
    out = await cycle(edited);

    assert.ok(out.result.conflicts.includes(ref('b1')), 'a later edit is a conflict');
    assert.deepEqual(
      getItem(store.getState(), ref('b1')).local.steps.map((x) => x.uuid),
      ['u1', 'u4', 'u6'],
    );
    assert.deepEqual(stepsOf(onServer, 'b1'), ['u1', 'u5'], 'the server keeps its version');
  });

  it('leaves every recording, its entry and its own items as they were, and adopts the name alone', async () => {
    const declined = rec('c3', [1, 33]);
    start(proj([rec('c1', [1]), rec('c3', [1]), rec('c4', [1]), rec('c6', [1])]), (seed) => {
      recordDismissedIncoming(seed, ref('c3'), digestRecording(declined));
    });
    // On the server: the project renamed, R1 changed (a review), R3 at the
    // declined version, R6 changed while it is open here.
    onServer = proj([rec('c1', [1, 31]), declined, rec('c4', [1]), rec('c6', [1, 36])], 'p-n');
    const out = await cycle(
      proj([rec('c1', [1]), rec('c3', [1]), rec('c4', [1]), rec('c6', [1])]),
      ['c6'],
    );
    assert.deepEqual(out.result.review.sort(), [ID, ref('c1')].sort());
    const before = entries();
    // After the sync: R4 edited here, R5 created here.
    const here = structuredClone(out.local);
    recordingOf(here, 'c4').steps.push(s(44));
    here.recordings.push(rec('c5', [1]));

    const accepted = acceptReview(store.getState(), [here], ID);

    assert.equal(accepted.ok, true);
    const after = accepted.projects[0];
    assert.equal(after.name, 'p-n');
    assert.deepEqual(stepsOf(after, 'c1'), ['u1'], 'R1 under review keeps its version');
    assert.deepEqual(stepsOf(after, 'c3'), ['u1'], 'R3 keeps its version, not the declined one');
    assert.deepEqual(stepsOf(after, 'c4'), ['u1', 'u44'], 'the edit made after the sync stays');
    assert.ok(recordingOf(after, 'c5'), 'the recording created after the sync stays');
    assert.deepEqual(stepsOf(after, 'c6'), ['u1'], 'the open recording keeps its version');
    const state = store.getState();
    assert.ok(getItem(state, ref('c1')), "R1's review stays");
    assert.equal(
      state.dismissedIncoming[ref('c3')],
      digestRecording(declined),
      'the dismissal stays',
    );
    assert.deepEqual(entries(), before, 'every recording entry stays');
    assert.equal(getBaseline(state, ID).agreedState.name, 'p-n', 'the name is agreed');
  });

  it('keeps the versions this client sent of a recording, so an edit before its push is confirmed is sent', async () => {
    start(proj([rec('d1', [1])]));
    onServer = proj([rec('d1', [1])], 'p-n');
    // R is edited here and sent in the cycle that offers the rename.
    let out = await cycle(proj([rec('d1', [1, 2])]));
    assert.deepEqual(out.result.review, [ID]);
    assert.deepEqual(stepsOf(onServer, 'd1'), ['u1', 'u2'], 'the edit was sent');

    const accepted = acceptReview(store.getState(), [out.local], ID);
    const edited = structuredClone(accepted.projects[0]);
    recordingOf(edited, 'd1').steps.push(s(3));
    out = await cycle(edited);

    assert.deepEqual(out.result.conflicts, [], 'no conflict with its own earlier version');
    assert.deepEqual(stepsOf(onServer, 'd1'), ['u1', 'u2', 'u3'], 'the next edit was sent');
  });

  it('decides a review of a project the server deleted whole', async () => {
    start(proj([rec('e1', [1])]));
    onServer = null;
    globalThis.fetch = async (url) => {
      if (url.endsWith('/projects')) return { status: 200, ok: true, json: async () => [] };
      return { status: 404, ok: false, json: async () => ({}) };
    };
    const out = await cycle(proj([rec('e1', [1])]));
    assert.deepEqual(out.result.review, [ID]);

    const accepted = acceptReview(store.getState(), [out.local], ID);

    assert.equal(accepted.ok, true);
    assert.deepEqual(accepted.projects, [], 'the project leaves the list');
    assert.equal(getBaseline(store.getState(), ID), null);
  });
});

describe('declining a review of a project’s own name and metadata', () => {
  it('leaves every recording, its entry and its own items as they were, and the name here', async () => {
    const declined = rec('j3', [1, 33]);
    start(proj([rec('j1', [1]), rec('j2', [1]), rec('j3', [1]), rec('j6', [1])]), (seed) => {
      recordDismissedIncoming(seed, ref('j3'), digestRecording(declined));
    });
    // On the server: the project renamed, R1 changed (a review), R2 changed
    // while it was changed here too (a conflict), R3 at the declined version,
    // R6 changed while it is open here.
    onServer = proj([rec('j1', [1, 31]), rec('j2', [1, 25]), declined, rec('j6', [1, 36])], 'p-n');
    const out = await cycle(
      proj([rec('j1', [1]), rec('j2', [1, 24]), rec('j3', [1]), rec('j6', [1])]),
      ['j6'],
    );
    assert.deepEqual(out.result.review.sort(), [ID, ref('j1')].sort());
    assert.deepEqual(out.result.conflicts, [ref('j2')]);
    const before = entries();
    // After the sync: R5 created here.
    const here = structuredClone(out.local);
    here.recordings.push(rec('j5', [1]));

    const result = declineReview(store.getState(), [here], ID);

    assert.equal(result.ok, true);
    const after = result.projects[0];
    assert.equal(after.name, 'p', 'the name here stays');
    assert.deepEqual(stepsOf(after, 'j1'), ['u1'], 'R1 under review keeps its version');
    assert.deepEqual(stepsOf(after, 'j2'), ['u1', 'u24'], 'R2 in conflict keeps its version');
    assert.deepEqual(stepsOf(after, 'j3'), ['u1'], 'R3 keeps its version');
    assert.deepEqual(stepsOf(after, 'j6'), ['u1'], 'the open recording keeps its version');
    assert.ok(recordingOf(after, 'j5'), 'the recording created after the sync stays');
    const state = store.getState();
    assert.ok(getItem(state, ref('j1')), "R1's review stays");
    assert.ok(getItem(state, ref('j2')), "R2's conflict stays");
    assert.equal(
      state.dismissedIncoming[ref('j3')],
      digestRecording(declined),
      "R3's dismissal stays",
    );
    assert.deepEqual(entries(), before, 'every recording entry stays');
  });

  it('is not offered again when only a recording changes on the server', async () => {
    start(proj([rec('f1', [1])]));
    onServer = proj([rec('f1', [1])], 'p-n');
    let out = await cycle(proj([rec('f1', [1])]));
    assert.deepEqual(out.result.review, [ID]);
    assert.equal(declineReview(store.getState(), [out.local], ID).ok, true);

    onServer = proj([rec('f1', [1, 2])], 'p-n');
    out = await cycle(out.local);

    assert.ok(!out.result.review.includes(ID), 'the declined rename is not offered again');
    assert.ok(out.result.review.includes(ref('f1')), 'the recording change is');
  });

  it('keeps the versions this client sent of a recording, so an edit before its push is confirmed is sent', async () => {
    start(proj([rec('g1', [1])]));
    onServer = proj([rec('g1', [1])], 'p-n');
    let out = await cycle(proj([rec('g1', [1, 2])]));
    assert.deepEqual(out.result.review, [ID]);

    assert.equal(declineReview(store.getState(), [out.local], ID).ok, true);
    const edited = structuredClone(out.local);
    recordingOf(edited, 'g1').steps.push(s(3));
    out = await cycle(edited);

    assert.deepEqual(out.result.conflicts, [], 'no conflict with its own earlier version');
    assert.deepEqual(stepsOf(onServer, 'g1'), ['u1', 'u2', 'u3'], 'the next edit was sent');
  });

  it('does not offer a rename declined as a whole-project version while the server holds that same version', async () => {
    const offered = proj([rec('i1', [1])], 'p-n');
    start(proj([rec('i1', [1])]), (seed) => {
      recordDismissedIncoming(seed, ID, digestProject(offered));
    });
    onServer = structuredClone(offered);

    const out = await cycle(proj([rec('i1', [1])]));

    assert.ok(!out.result.review.includes(ID), 'the declined rename is not offered again');
  });

  it('offers a rename declined as a whole-project version again once a recording changes on the server', async () => {
    const offered = proj([rec('k1', [1])], 'p-n');
    start(proj([rec('k1', [1])]), (seed) => {
      recordDismissedIncoming(seed, ID, digestProject(offered));
    });
    onServer = proj([rec('k1', [1, 2])], 'p-n');

    const out = await cycle(proj([rec('k1', [1])]));

    assert.ok(out.result.review.includes(ID), 'the rename is offered again');
  });

  it('offers a rename declined as a whole-project version again once the server holds a third name', async () => {
    const offered = proj([rec('m1', [1])], 'p-n');
    start(proj([rec('m1', [1])]), (seed) => {
      recordDismissedIncoming(seed, ID, digestProject(offered));
    });
    onServer = proj([rec('m1', [1])], 'p-third');

    const out = await cycle(proj([rec('m1', [1])]));

    assert.ok(out.result.review.includes(ID), 'the third name is offered');
  });

  it('keeps the deletion marker of a declined server deletion of the project', async () => {
    start(proj([rec('h1', [1])]));
    globalThis.fetch = async (url) => {
      if (url.endsWith('/projects')) return { status: 200, ok: true, json: async () => [] };
      return { status: 404, ok: false, json: async () => ({}) };
    };
    let out = await cycle(proj([rec('h1', [1])]));
    assert.deepEqual(out.result.review, [ID]);
    store.getState().sentVersions[ID] = { [rid('h1')]: ['sent'], project: ['sent'] };
    assert.equal(declineReview(store.getState(), [out.local], ID).ok, true);
    assert.equal(
      store.getState().sentVersions[ID],
      undefined,
      "every unit's kept versions dropped",
    );
    setSettings(store.getState(), { autoAcceptDeletions: true });

    out = await cycle(out.local);

    assert.deepEqual(out.result.review, [], 'not offered again');
    assert.deepEqual(out.result.autoAppliedDeletions, [], 'not applied');
    assert.ok(out.local, 'the project stays here');
  });
});
