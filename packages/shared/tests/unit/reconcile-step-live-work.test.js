/**
 * reconcile-step-live-work.test.js: a sync cycle works on the person's work as
 * it stands when its reconcile step runs, and loses nothing done while it runs.
 *
 * The reconcile step reads the local projects, the live-work state and the
 * durable sync state, reconciles them with the pull, and puts the reconciled
 * projects in place, all in one step (sync-protocol SP-6). The protections
 * apply again in that step (SP-7). Each payload is fixed in it (SP-13), and no
 * change to the sync state comes between the step's read and its persist
 * (SP-19).
 *
 * The host here holds its projects the way a panel does: the cycle reads them
 * through `readLocal()` and puts the reconciled ones in place through
 * `adopt()`, and nothing else replaces them. The projects passed as the third
 * argument are a copy taken when the cycle starts, as a host that copies its
 * model hands them over. The server keeps what is pushed, and a case can hold
 * the manifest read (the pull) or the first push until it releases it.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync } from '../../sync-client.js';
import { createEmptySyncState, loadSyncState, saveSyncState } from '../../sync-store.js';
import { acceptReview } from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';
import { stampFromSchema } from '../../lib/format-stamp.js';

const P_ID = '01900000-0000-7000-8000-000000000201';
const R1_ID = '01900000-0000-7000-8000-000000000202';
const R2_ID = '01900000-0000-7000-8000-000000000203';
const Q_ID = '01900000-0000-7000-8000-000000000204';
const S_ID = '01900000-0000-7000-8000-000000000205';
const P2_ID = '01900000-0000-7000-8000-000000000206';
const R3_ID = '01900000-0000-7000-8000-000000000207';

const step = (uuid, n = 1) => ({ uuid, logical_id: uuid, step_number: n, deleted: false });
const STEP_A = step('01900000-0000-7000-8000-0000000002a1');
const STEP_B = step('01900000-0000-7000-8000-0000000002b1', 2);
const STEP_C = step('01900000-0000-7000-8000-0000000002c1', 2);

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

function makeResponse(status, body = null) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** The server's copy of each project, by id, and every push it took. */
let kept;
let pushes;
/** The request held next: 'pull' (the manifest read) or 'push' (a PUT), with its gate. */
let holdNext;

function installServer() {
  kept = new Map();
  pushes = [];
  holdNext = null;
  globalThis.fetch = async (url, options) => {
    const method = options?.method ?? 'GET';
    const isPush = method === 'PUT';
    const isManifest = !isPush && url.endsWith('/projects');
    if (
      holdNext &&
      ((holdNext.kind === 'push' && isPush) || (holdNext.kind === 'pull' && isManifest))
    ) {
      const gate = holdNext;
      holdNext = null;
      gate.reached();
      await gate.released;
    }
    const id = decodeURIComponent(url.split('/').pop());
    if (isPush) {
      const body = JSON.parse(options.body);
      pushes.push(body);
      kept.set(id, body);
      return makeResponse(200, { ok: true });
    }
    if (isManifest) {
      return makeResponse(
        200,
        [...kept.values()].map((p) => ({ project_id: p.project.project_id, name: p.project.name })),
      );
    }
    return kept.has(id) ? makeResponse(200, structuredClone(kept.get(id))) : makeResponse(404);
  };
}

/** Hold the next request of the kind; resolves `reached` when it is held. */
function hold(kind) {
  let reached;
  let release;
  const gate = {
    kind,
    reached: null,
    released: new Promise((r) => (release = r)),
  };
  const isReached = new Promise((r) => (reached = r));
  gate.reached = reached;
  holdNext = gate;
  return { reached: isReached, release };
}

/** Put a project on the server as another device would push it. */
function serverHolds(projectValue) {
  const { recordings, ...meta } = structuredClone(projectValue);
  kept.set(projectValue.project_id, {
    docent_format: stampFromSchema(STUB_SCHEMA),
    project: meta,
    recordings,
  });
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
    getState() {
      return saved;
    },
  };
}

function passValidator() {
  return true;
}
passValidator.errors = [];

/**
 * A host holding its projects the way a panel does. The cycle reads them
 * through `readLocal()` and puts the reconciled ones in place through
 * `adopt()`; nothing else replaces them.
 */
function makeHost(projects) {
  const host = {
    projects,
    capture: false,
    locked: [],
    pending: [],
    adopted: 0,
  };
  host.live = {
    isCaptureActive: () => host.capture,
    getLockedRecordingIds: () => new Set(host.locked),
    recordingsWithPendingActions: () => new Set(host.pending),
    readLocal: () => host.projects,
    adopt: (next) => {
      host.projects = next;
      host.adopted += 1;
    },
  };
  return host;
}

/** One cycle, handed a copy of the host's projects taken as it starts. */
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

const findProject = (projects, id) => projects.find((p) => p.project_id === id);
const findRecording = (projects, pid, rid) =>
  findProject(projects, pid)?.recordings.find((r) => r.recording_id === rid);
const pushedProject = (id) => pushes.filter((b) => b.project.project_id === id);
const stepIds = (rec) => (rec ? rec.steps.map((s) => s.uuid) : null);

/** P with R1 (one step), pushed and then agreed with the server. */
async function agreedHost() {
  installServer();
  const store = makeStore();
  const host = makeHost([project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A])])]);
  await runCycle(host, store);
  await runCycle(host, store);
  pushes = [];
  return { host, store };
}

describe('work done while a sync runs (SP-6)', () => {
  it('regression_910_work_made_while_the_pull_is_held_is_reconciled_and_pushed', async () => {
    const { host, store } = await agreedHost();
    serverHolds(project(S_ID, 'S', [recording(R3_ID, 'R3', [STEP_A])]));

    const pull = hold('pull');
    const running = runCycle(host, store);
    await pull.reached;
    // A step committed to R1, a recording made in P, and a project made.
    findRecording(host.projects, P_ID, R1_ID).steps.push(STEP_B);
    findProject(host.projects, P_ID).recordings.push(recording(R2_ID, 'R2', [STEP_C]));
    host.projects.push(project(Q_ID, 'Q', [recording(R3_ID, 'Q1', [STEP_A])]));
    pull.release();
    const result = await running;

    assert.equal(result.halted, false);
    assert.deepEqual(
      stepIds(findRecording(host.projects, P_ID, R1_ID)),
      [STEP_A.uuid, STEP_B.uuid],
      'the step committed during the pull is kept here',
    );
    assert.ok(findRecording(host.projects, P_ID, R2_ID), 'the recording made is kept here');
    assert.ok(findProject(host.projects, Q_ID), 'the project made is kept here');
    const sentP = pushedProject(P_ID).at(-1);
    assert.ok(sentP, 'P is pushed');
    assert.deepEqual(
      stepIds(sentP.recordings.find((r) => r.recording_id === R1_ID)),
      [STEP_A.uuid, STEP_B.uuid],
      'the push carries the step committed during the pull',
    );
    assert.ok(
      sentP.recordings.some((r) => r.recording_id === R2_ID),
      'the push carries the recording made during the pull',
    );
    assert.equal(pushedProject(Q_ID).length, 1, 'the project made during the pull is pushed');
    assert.ok(findProject(host.projects, S_ID), 'the project the pull brought is in place');
  });

  it('regression_910_work_made_while_the_push_is_held_stays_here_and_the_next_cycle_pushes_it', async () => {
    const { host, store } = await agreedHost();
    serverHolds(project(S_ID, 'S', [recording(R3_ID, 'R3', [STEP_A])]));
    // An edit here, so this cycle pushes P.
    findProject(host.projects, P_ID).recordings.push(recording(R2_ID, 'R2', [STEP_A]));

    const push = hold('push');
    const running = runCycle(host, store);
    await push.reached;
    findRecording(host.projects, P_ID, R1_ID).steps.push(STEP_B);
    host.projects.push(project(Q_ID, 'Q', [recording(R3_ID, 'Q1', [STEP_A])]));
    push.release();
    const first = await running;

    assert.equal(first.halted, false);
    assert.ok(findProject(host.projects, S_ID), 'the project the pull brought is in place');
    assert.deepEqual(
      stepIds(findRecording(host.projects, P_ID, R1_ID)),
      [STEP_A.uuid, STEP_B.uuid],
      'the step committed during the push is kept here',
    );
    assert.ok(findProject(host.projects, Q_ID), 'the project made during the push is kept here');
    assert.deepEqual(
      stepIds(pushedProject(P_ID)[0].recordings.find((r) => r.recording_id === R1_ID)),
      [STEP_A.uuid],
      'the step committed during the push is not in this push',
    );

    pushes = [];
    const second = await runCycle(host, store);

    assert.deepEqual(second.conflicts, [], 'no conflict');
    assert.deepEqual(second.review, [], 'no review');
    assert.deepEqual(
      stepIds(
        pushedProject(P_ID)
          .at(-1)
          ?.recordings.find((r) => r.recording_id === R1_ID),
      ),
      [STEP_A.uuid, STEP_B.uuid],
      'the next cycle pushes the step as local work',
    );
    assert.equal(pushedProject(Q_ID).length, 1, 'the next cycle pushes the project');
  });
});

describe('each payload is fixed in the reconcile step (SP-13)', () => {
  it('payload_is_fixed_at_the_reconcile_step_and_its_kept_version_is_what_was_sent', async () => {
    installServer();
    const store = makeStore();
    const host = makeHost([
      project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A])]),
      project(P2_ID, 'P2', [recording(R2_ID, 'R2', [STEP_A])]),
    ]);

    const push = hold('push');
    const running = runCycle(host, store);
    await push.reached;
    // Both projects are new here, so both are pushed; the first push is held.
    // Change both while it is held.
    for (const p of host.projects) p.recordings[0].steps.push(STEP_B);
    push.release();
    await running;

    assert.equal(pushes.length, 2, 'both projects pushed');
    for (const body of pushes) {
      assert.deepEqual(
        stepIds(body.recordings[0]),
        [STEP_A.uuid],
        `${body.project.name}: the push carries the version the reconcile step read`,
      );
    }

    // The next cycle reads each change as local work, not as a conflict: the
    // version kept of what was sent is what was sent.
    pushes = [];
    const next = await runCycle(host, store);
    assert.deepEqual(next.conflicts, [], 'no conflict');
    assert.equal(pushes.length, 2, 'both changes pushed');
  });
});

describe('the protections apply again in the reconcile step (SP-7)', () => {
  /** P agreed, and the server holding a new step in R1 that this side has not seen. */
  async function incomingChange() {
    const ctx = await agreedHost();
    serverHolds(project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A, STEP_C])]));
    return ctx;
  }

  it('regression_910_a_recording_opened_while_the_pull_is_held_is_locked', async () => {
    const { host, store } = await incomingChange();

    const pull = hold('pull');
    const running = runCycle(host, store);
    await pull.reached;
    host.locked = [R1_ID];
    pull.release();
    const result = await running;

    assert.equal(result.halted, false);
    assert.deepEqual(result.review, [], 'the change to the open recording is not offered');
    assert.deepEqual(Object.keys(store.getState().reviews), [], 'no review stored');
  });

  it('regression_910_a_recording_left_while_the_pull_is_held_is_not_locked', async () => {
    const { host, store } = await incomingChange();
    host.locked = [R1_ID];

    const pull = hold('pull');
    const running = runCycle(host, store);
    await pull.reached;
    host.locked = [];
    pull.release();
    const result = await running;

    assert.deepEqual(result.review, [`${P_ID}:${R1_ID}`], 'the change is offered for review');
  });

  it('regression_910_a_capture_started_while_the_pull_is_held_halts_the_cycle_with_nothing_written', async () => {
    const { host, store } = await incomingChange();
    const before = structuredClone(store.getState());
    const projectsBefore = host.projects;

    const pull = hold('pull');
    const running = runCycle(host, store);
    await pull.reached;
    host.capture = true;
    pull.release();
    const result = await running;

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'capture-active');
    assert.deepEqual(store.getState(), before, 'the sync state is not written');
    assert.equal(host.projects, projectsBefore, 'the local projects are not replaced');
    assert.deepEqual(pushes, [], 'nothing pushed');
  });

  it('regression_910_pending_actions_unprotected_at_the_reconcile_step_halt_the_cycle', async () => {
    const { host, store } = await incomingChange();
    const before = structuredClone(store.getState());

    const pull = hold('pull');
    const running = runCycle(host, store);
    await pull.reached;
    host.pending = [R1_ID];
    pull.release();
    const result = await running;

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'pending-actions-unprotected');
    assert.deepEqual(store.getState(), before, 'the sync state is not written');
    assert.deepEqual(pushes, [], 'nothing pushed');
  });
});

describe('changes to the sync state while a cycle runs (SP-19)', () => {
  /** P agreed, the server changed R1, and a cycle has stored that change for review. */
  async function reviewWaiting() {
    const ctx = await agreedHost();
    serverHolds(project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A, STEP_C])]));
    const result = await runCycle(ctx.host, ctx.store);
    assert.deepEqual(result.review, [`${P_ID}:${R1_ID}`]);
    pushes = [];
    return ctx;
  }

  /** The person accepts the review, as the resolution view does it. */
  async function acceptNow(host, store) {
    const state = await loadSyncState(store);
    const outcome = acceptReview(state, host.projects, `${P_ID}:${R1_ID}`);
    assert.equal(outcome.ok, true);
    await saveSyncState(store, state);
    host.projects = outcome.projects;
  }

  it('regression_910_a_review_accepted_while_the_pull_is_held_is_reconciled_in_that_cycle', async () => {
    const { host, store } = await reviewWaiting();

    const pull = hold('pull');
    const running = runCycle(host, store);
    await pull.reached;
    await acceptNow(host, store);
    pull.release();
    const result = await running;

    assert.equal(result.halted, false);
    assert.deepEqual(result.conflicts, [], 'no conflict');
    assert.deepEqual(
      stepIds(findRecording(host.projects, P_ID, R1_ID)),
      [STEP_A.uuid, STEP_C.uuid],
      'the accepted version stays here',
    );
    assert.deepEqual(
      pushedProject(P_ID).map((b) => stepIds(b.recordings.find((r) => r.recording_id === R1_ID))),
      [],
      'the version from before the decision is not pushed over the server',
    );
  });

  it('a_review_accepted_while_the_push_is_held_is_kept', async () => {
    const { host, store } = await reviewWaiting();
    // Something else to push, so the cycle reaches a push to hold.
    host.projects.push(project(Q_ID, 'Q', [recording(R3_ID, 'Q1', [STEP_A])]));

    const push = hold('push');
    const running = runCycle(host, store);
    await push.reached;
    await acceptNow(host, store);
    push.release();
    await running;

    const state = store.getState();
    assert.deepEqual(Object.keys(state.reviews), [], 'the review stays decided');
    assert.deepEqual(
      stepIds(findRecording(host.projects, P_ID, R1_ID)),
      [STEP_A.uuid, STEP_C.uuid],
      'the accepted version stays here',
    );
  });

  it('a_settings_change_while_the_pull_or_the_push_is_held_is_kept', async () => {
    for (const kind of ['pull', 'push']) {
      installServer();
      const store = makeStore();
      const host = makeHost([project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A])])]);

      const gate = hold(kind);
      const running = runCycle(host, store);
      await gate.reached;
      const state = await loadSyncState(store);
      state.settings.autoAcceptUpdates = true;
      await saveSyncState(store, state);
      gate.release();
      await running;

      assert.equal(
        store.getState().settings.autoAcceptUpdates,
        true,
        `the setting changed while the ${kind} was held is kept`,
      );
    }
  });
});

describe('callers that pass no readLocal and adopt', () => {
  it('reconcile the projects they hand over and return the result, as before', async () => {
    installServer();
    const store = makeStore();
    serverHolds(project(S_ID, 'S', [recording(R3_ID, 'R3', [STEP_A])]));
    const local = [project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A])])];
    const live = {
      isCaptureActive: () => false,
      getLockedRecordingIds: () => new Set(),
      recordingsWithPendingActions: () => new Set(),
    };

    const { result, projects } = await sync(
      'https://srv.test',
      null,
      local,
      STUB_SCHEMA,
      passValidator,
      store,
      live,
    );

    assert.equal(result.halted, false);
    assert.ok(findProject(projects, P_ID), 'the projects handed over are in the result');
    assert.ok(findProject(projects, S_ID), 'the pulled project is in the result');
    assert.equal(pushedProject(P_ID).length, 1, 'the project handed over is pushed');
  });
});

describe('a cycle that stops (SP-19)', () => {
  it('a_persist_that_fails_puts_the_local_projects_read_back', async () => {
    installServer();
    serverHolds(project(S_ID, 'S', [recording(R3_ID, 'R3', [STEP_A])]));
    const store = {
      async load() {
        return createEmptySyncState();
      },
      async save() {
        throw new Error('disk full');
      },
    };
    const host = makeHost([project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A])])]);
    const before = structuredClone(host.projects);

    const result = await runCycle(host, store);

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
    assert.deepEqual(host.projects, before, 'the local projects are as they were');
    assert.equal(findProject(host.projects, S_ID), undefined, 'the pulled project is not here');
    assert.equal(pushes.length, 0, 'nothing is pushed');
  });
});

describe('a host that holds its model off for the reconcile step', () => {
  it('reads the sync state only once the hold is granted, and releases it after the persist', async () => {
    installServer();
    const events = [];
    let saved = createEmptySyncState();
    const store = {
      async load() {
        events.push('load');
        return structuredClone(saved);
      },
      async save(state) {
        events.push('save');
        saved = structuredClone(state);
      },
    };
    const host = makeHost([project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A])])]);
    let grant;
    host.live.holdStep = () => {
      events.push('hold asked');
      return new Promise((resolve) => {
        grant = () => {
          events.push('hold granted');
          resolve(() => events.push('released'));
        };
      });
    };

    const running = runCycle(host, store);
    for (let i = 0; i < 20 && !grant; i++) await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(events, ['hold asked'], 'nothing read before the hold is granted');
    grant();
    await running;

    assert.deepEqual(events, ['hold asked', 'hold granted', 'load', 'save', 'released']);
    assert.equal(host.adopted, 1, 'the merge is taken in within the hold');
  });
});

describe('a host that cannot hold its model off for the reconcile step', () => {
  it('a_hold_that_fails_halts_the_cycle_as_an_internal_failure_with_nothing_written', async () => {
    installServer();
    serverHolds(project(S_ID, 'S', [recording(R3_ID, 'R3', [STEP_A])]));
    const store = makeStore();
    const host = makeHost([project(P_ID, 'P', [recording(R1_ID, 'R1', [STEP_A])])]);
    const before = structuredClone(host.projects);
    host.live.holdStep = async () => {
      throw new Error('a panel did not tell its view');
    };

    const result = await runCycle(host, store);

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
    assert.equal(host.adopted, 0, 'nothing is taken in');
    assert.deepEqual(host.projects, before, 'the local projects are as they were');
    assert.deepEqual(store.getState(), createEmptySyncState(), 'the sync state is not written');
    assert.equal(pushes.length, 0, 'nothing is pushed');
  });
});
